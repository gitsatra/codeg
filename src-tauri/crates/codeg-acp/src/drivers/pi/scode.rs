//! The built-in SCode harness layer shipped inside Codeg.
//!
//! SCode is a Pi extension plus its helper modules. Rather than touching the
//! user's global `~/.pi/agent`, every launch materialises the embedded copy
//! under Codeg's extension root and passes it to Pi with `-e`, so each SCode
//! session — including SCode's own child sessions — gets the same tools,
//! effort policy, plan mode, memory and guards from this build.

use std::path::{Path, PathBuf};

use crate::commands::mcp_engine::fsio;

/// The extension entry point, as shipped.
pub const SOURCE: &str = include_str!("../../../resources/scode/index.ts");

/// SCode's Pi defaults (provider, model, thinking level, retries, compaction).
pub const SETTINGS: &str = include_str!("../../../resources/scode/settings.json");

/// Helper modules imported by `index.ts`, as `(name, source)`.
pub const MODULES: &[(&str, &str)] = &[
    ("scode-effort.mjs", include_str!("../../../resources/scode/scode-effort.mjs")),
    ("scode-index.mjs", include_str!("../../../resources/scode/scode-index.mjs")),
    ("scode-loop.mjs", include_str!("../../../resources/scode/scode-loop.mjs")),
    ("scode-memory.mjs", include_str!("../../../resources/scode/scode-memory.mjs")),
    ("scode-orca.mjs", include_str!("../../../resources/scode/scode-orca.mjs")),
    ("scode-plan.mjs", include_str!("../../../resources/scode/scode-plan.mjs")),
    ("scode-prompt.mjs", include_str!("../../../resources/scode/scode-prompt.mjs")),
    ("scode-shape.mjs", include_str!("../../../resources/scode/scode-shape.mjs")),
    ("scode-steer.mjs", include_str!("../../../resources/scode/scode-steer.mjs")),
    ("scode-telemetry.mjs", include_str!("../../../resources/scode/scode-telemetry.mjs")),
    ("scode-ultra.mjs", include_str!("../../../resources/scode/scode-ultra.mjs")),
    ("scode-verification.mjs", include_str!("../../../resources/scode/scode-verification.mjs")),
];

/// The directory SCode's files live in, beside Codeg's own extension.
fn dir(root: &Path) -> PathBuf {
    root.join("scode")
}

/// Whether the user's Pi agent directory already carries an SCode extension
/// that Pi discovers on its own. Passing the embedded copy as well would make
/// both register the same tools, and Pi refuses to start on the conflict.
pub fn installed_in(agent_dir: &Path) -> bool {
    let dir = agent_dir.join("extensions").join("scode");
    dir.join("index.ts").is_file() || dir.join("index.js").is_file()
}

/// Write the embedded SCode extension and all its helper modules if any file
/// differs; return the entry point for Pi's `-e` loader.
pub fn ensure(root: &Path) -> std::io::Result<PathBuf> {
    let dir = dir(root);
    std::fs::create_dir_all(&dir)?;
    if fsio::read_bytes(&dir.join("index.ts"))?.as_deref() != Some(SOURCE.as_bytes()) {
        fsio::write_atomic(&dir.join("index.ts"), SOURCE.as_bytes())?;
    }
    for (name, source) in MODULES {
        let path = dir.join(name);
        if fsio::read_bytes(&path)?.as_deref() != Some(source.as_bytes()) {
            fsio::write_atomic(&path, source.as_bytes())?;
        }
    }
    let entry = dir.join("index.ts");
    if fsio::read_bytes(&entry)?.as_deref() != Some(SOURCE.as_bytes()) {
        return Err(std::io::Error::other(format!(
            "{} does not hold SCode's extension after writing it",
            entry.display()
        )));
    }
    Ok(entry)
}

/// Make Pi load the SCode entry point in `spec`.
pub fn apply(spec: &mut crate::driver::process::LaunchSpec, entry: &Path) {
    spec.args.extend([
        super::extension::EXTENSION_FLAG.to_owned(),
        entry.to_string_lossy().into_owned(),
    ]);
}

/// Merge objects recursively, incoming values winning on conflicts.
fn merge(base: &mut serde_json::Map<String, serde_json::Value>, incoming: &serde_json::Map<String, serde_json::Value>) {
    for (key, value) in incoming {
        match (base.get_mut(key), value) {
            (Some(serde_json::Value::Object(existing)), serde_json::Value::Object(next)) => {
                merge(existing, next);
            }
            _ => {
                base.insert(key.clone(), value.clone());
            }
        }
    }
}

/// Ensure `agent_dir/settings.json` carries SCode's model/provider and
/// reliability defaults while keeping every other key the user has there.
pub fn ensure_settings(agent_dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(agent_dir)?;
    let path = agent_dir.join("settings.json");
    let mut current = fsio::read_bytes(&path)?
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default();
    let incoming: serde_json::Map<String, serde_json::Value> =
        serde_json::from_str(SETTINGS).unwrap_or_default();
    merge(&mut current, &incoming);
    let output = serde_json::to_vec_pretty(&serde_json::Value::Object(current))
        .map_err(std::io::Error::other)?;
    let mut with_newline = output;
    with_newline.push(b'\n');
    if fsio::read_bytes(&path)?.as_deref() != Some(with_newline.as_slice()) {
        fsio::write_atomic(&path, &with_newline)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_defaults_merge_into_existing_pi_settings() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("settings.json");
        std::fs::write(&file, r#"{"theme":"dark","retry":{"maxRetries":1,"other":true}}"#)
            .unwrap();
        ensure_settings(dir.path()).unwrap();
        let value: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(value["theme"], "dark");
        assert_eq!(value["defaultProvider"], "opencode-go");
        assert_eq!(value["defaultModel"], "deepseek-v4.1-flash");
        assert_eq!(value["defaultThinkingLevel"], "high");
        assert_eq!(value["retry"]["maxRetries"], 5);
        assert_eq!(value["retry"]["other"], true);
    }

    #[test]
    fn detects_user_installed_scode_extension() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!installed_in(dir.path()));
        let ext = dir.path().join("extensions").join("scode");
        std::fs::create_dir_all(&ext).unwrap();
        assert!(!installed_in(dir.path()));
        std::fs::write(ext.join("index.ts"), "").unwrap();
        assert!(installed_in(dir.path()));
    }

    #[test]
    fn writes_index_and_every_imported_module() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("pi-extension");
        let entry = ensure(&root).unwrap();
        assert_eq!(entry, root.join("scode").join("index.ts"));
        assert_eq!(std::fs::read_to_string(&entry).unwrap(), SOURCE);
        for (name, source) in MODULES {
            assert_eq!(
                std::fs::read_to_string(root.join("scode").join(name)).unwrap(),
                *source,
                "{name}"
            );
        }
    }
}
