#!/usr/bin/env node
// Patch Pi's global HTTP dispatcher to raise the undici connect timeout above
// its 10s default. Long or flaky routes to opencode.ai:443 were failing with
// UND_ERR_CONNECT_TIMEOUT before a slow-but-working connection could finish.
// Idempotent; rerun via `bash scode/install.sh` after every Pi update.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_CONNECT_TIMEOUT_MS = 30000;
const MARKER = "SCODE_CONNECT_TIMEOUT_MS";

const CORE_RESOLVER = `const DEFAULT_HTTP_CONNECT_TIMEOUT_MS = ${DEFAULT_CONNECT_TIMEOUT_MS}; // scode: raised from undici 10s default
function resolveConnectTimeoutMs() {
    const raw = Number.parseInt(process.env.${MARKER} ?? "", 10);
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_HTTP_CONNECT_TIMEOUT_MS;
}
`;

function patchCore(source) {
  if (source.includes(MARKER)) return { changed: false, source };
  let out = source;
  if (!out.includes("new undici.EnvHttpProxyAgent({")) {
    throw new Error("core dispatcher: EnvHttpProxyAgent constructor not found");
  }
  const anchor = /(new undici\.EnvHttpProxyAgent\(\{\s*allowH2: false,)/;
  if (!anchor.test(out)) {
    throw new Error("core dispatcher: EnvHttpProxyAgent allowH2 option not found");
  }
  out = out.replace(anchor, "$1\n        connectTimeout: resolveConnectTimeoutMs(),");
  const constAnchor = /(const DEFAULT_AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS = 2_000;\n)/;
  if (constAnchor.test(out)) {
    out = out.replace(constAnchor, `$1${CORE_RESOLVER}`);
  } else {
    const before = /(export function configureHttpDispatcher\()/;
    if (!before.test(out)) throw new Error("core dispatcher: configureHttpDispatcher not found");
    out = out.replace(before, `${CORE_RESOLVER}$1`);
  }
  return { changed: true, source: out };
}

function patchBundle(source) {
  if (source.includes(MARKER)) return { changed: false, source };
  const anchor = /(new undici\.EnvHttpProxyAgent\(\{allowH2:!1,)/;
  if (!anchor.test(source)) {
    throw new Error("bundle dispatcher: EnvHttpProxyAgent constructor not found");
  }
  const expr = `connectTimeout:(Number.parseInt(process.env.${MARKER}??\`\`,10)>0?Number.parseInt(process.env.${MARKER}??\`\`,10):${DEFAULT_CONNECT_TIMEOUT_MS}),`;
  const out = source.replace(anchor, `$1${expr}`);
  return { changed: true, source: out };
}

export function findPiPackageRoot(startDir = process.cwd()) {
  const candidates = [
    process.env.SCODE_PI_PACKAGE_ROOT,
    path.join(process.env.HOME || "", ".local/lib/node_modules/@earendil-works/pi-coding-agent")
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "package.json"))) return candidate;
  }
  // Walk up from the `pi` launcher symlink if it points into node_modules.
  try {
    const launcher = fs.realpathSync(path.join(process.env.HOME || "", ".local/bin/pi"));
    let dir = path.dirname(launcher);
    for (let i = 0; i < 4; i++) {
      if (fs.existsSync(path.join(dir, "package.json"))) return dir;
      dir = path.dirname(dir);
    }
  } catch {}
  return null;
}

export function patchPiResilience(packageRoot) {
  const results = [];
  const targets = [path.join(packageRoot, "dist/core/http-dispatcher.js")];
  const chunksDir = path.join(packageRoot, "dist/bundle/chunks");
  if (fs.existsSync(chunksDir)) {
    for (const name of fs.readdirSync(chunksDir)) {
      if (!name.endsWith(".js")) continue;
      const file = path.join(chunksDir, name);
      const text = fs.readFileSync(file, "utf8");
      if (text.includes("new undici.EnvHttpProxyAgent({")) targets.push(file);
    }
  }
  for (const file of targets) {
    if (!fs.existsSync(file)) continue;
    const original = fs.readFileSync(file, "utf8");
    const isCore = file.endsWith("http-dispatcher.js");
    const { changed, source } = isCore ? patchCore(original) : patchBundle(original);
    if (changed) {
      if (!fs.existsSync(`${file}.scode-bak`)) fs.writeFileSync(`${file}.scode-bak`, original);
      fs.writeFileSync(file, source);
    }
    results.push({ file, changed });
  }
  if (!results.some((r) => r.file.endsWith("http-dispatcher.js"))) {
    throw new Error(`http-dispatcher.js not found under ${packageRoot}`);
  }
  return results;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const root = findPiPackageRoot();
  if (!root) {
    console.error("[scode] Pi package not found; skipped HTTP connect-timeout patch");
    process.exit(0);
  }
  try {
    const results = patchPiResilience(root);
    const changed = results.filter((r) => r.changed).length;
    console.log(`[scode] Pi HTTP connect timeout patch: ${changed} file(s) updated (${results.length} checked) in ${root}`);
  } catch (error) {
    console.error(`[scode] Pi HTTP connect-timeout patch failed: ${error.message}`);
    process.exit(1);
  }
}
