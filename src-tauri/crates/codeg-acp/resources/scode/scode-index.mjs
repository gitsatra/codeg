// SCode per-directory project index (v3).
// Generates a compact map from code structure (no LLM calls) and keeps a
// content-addressed parse cache in .scode/cache.json so unchanged code is not
// re-parsed and same-size/same-mtime edits are still detected.

import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const INDEX_VERSION = 3;

const SKIP_DIRS = new Set([
	".git", ".hg", ".svn", ".scode", "node_modules", "dist", "build", "out",
	"target", "vendor", "coverage", ".next", ".nuxt", ".turbo", ".cache",
	"__pycache__", ".venv", "venv", "env", ".idea", ".vscode", ".pytest_cache",
	".mypy_cache", ".ruff_cache", "Pods", ".gradle", "bin", "obj",
]);

const SKIP_FILES = new Set([
	"package-lock.json", "pnpm-lock.yaml", "yarn.lock", "composer.lock",
	"Cargo.lock", "poetry.lock", "Gemfile.lock", "go.sum",
]);

const CODE_EXT = new Set([
	".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs",
	".php", ".rb", ".java", ".kt", ".cs", ".c", ".h", ".cpp", ".hpp",
	".swift", ".vue", ".svelte",
]);

const MAX_FILES = 8000;
const MAX_PARSE_BYTES = 32 * 1024;

async function exists(p) {
	try { await fs.access(p); return true; } catch { return false; }
}

function isSecretName(name) {
	return name === ".env" || name.startsWith(".env.") || name.endsWith(".pem") ||
		name.endsWith(".key") || name === "id_rsa" || name === "id_ed25519";
}

async function walk(root, rel = "", acc = { files: [], dirs: new Set() }) {
	const abs = path.join(root, rel);
	let entries;
	try {
		entries = await fs.readdir(abs, { withFileTypes: true });
	} catch {
		return acc;
	}
	entries.sort((a, b) => a.name.localeCompare(b.name));
	for (const e of entries) {
		if (acc.files.length >= MAX_FILES) break;
		const r = rel ? `${rel}/${e.name}` : e.name;
		if (e.isDirectory()) {
			if (SKIP_DIRS.has(e.name) || e.name.startsWith(".") && e.name !== ".github") continue;
			acc.dirs.add(r);
			await walk(root, r, acc);
		} else if (e.isFile()) {
			if (SKIP_FILES.has(e.name) || isSecretName(e.name)) continue;
			if (e.name.startsWith(".") && !e.name.startsWith(".env.example")) continue;
			let st;
			try { st = await fs.stat(path.join(root, r)); } catch { continue; }
			if (st.size > 2 * 1024 * 1024) continue;
			acc.files.push({ rel: r, size: st.size, mtimeMs: Math.floor(st.mtimeMs) });
		}
	}
	return acc;
}

function dirOf(rel) {
	const i = rel.lastIndexOf("/");
	return i < 0 ? "" : rel.slice(0, i);
}

function extOf(rel) {
	return path.extname(rel).toLowerCase();
}

function uniq(arr) {
	return [...new Set(arr)];
}

function lineStarts(text) {
	const starts = [0];
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === 10) starts.push(i + 1);
	}
	return starts;
}

function lineAt(starts, index) {
	let lo = 0, hi = starts.length - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (starts[mid] <= index) lo = mid; else hi = mid - 1;
	}
	return lo + 1;
}

export function extractSymbols(text, ext) {
	const out = [];
	const seen = new Set();
	const starts = lineStarts(text);
	const push = (name, index) => {
		if (!name || name.length <= 1 || seen.has(name) || out.length >= 24) return;
		seen.add(name);
		out.push({ name, line: lineAt(starts, index) });
	};
	const patterns = [];
	if ([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte"].includes(ext)) {
		patterns.push(
			/\bexport\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g,
			/\bexport\s+(?:default\s+)?class\s+([A-Za-z_$][\w$]*)/g,
			/\bexport\s+(?:async\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g,
			/\bexport\s+(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/g,
			/\b(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g,
			/\bclass\s+([A-Za-z_$][\w$]*)/g,
			/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)\s*=>|function|[A-Za-z_$][\w$]*\s*=>)/g,
		);
	} else if (ext === ".py") {
		patterns.push(/^[ \t]*(?:async\s+)?def\s+(\w+)/gm, /^[ \t]*class\s+(\w+)/gm);
	} else if (ext === ".go") {
		patterns.push(/^[ \t]*func\s+(?:\([^)]*\)\s*)?(\w+)/gm, /^[ \t]*type\s+(\w+)/gm);
	} else if (ext === ".rs") {
		patterns.push(/\b(?:pub\s+)?(?:async\s+)?fn\s+(\w+)/g, /\b(?:pub\s+)?(?:struct|enum|trait)\s+(\w+)/g);
	} else if (ext === ".php") {
		patterns.push(/\b(?:public|protected|private|static|\s)*function\s+(\w+)/g, /\b(?:class|interface|trait|enum)\s+(\w+)/g);
	} else if (ext === ".rb") {
		patterns.push(/^[ \t]*def\s+(?:self\.)?(\w+[?!]?)/gm, /^[ \t]*(?:class|module)\s+(\w+)/gm);
	} else if ([".java", ".kt", ".cs", ".c", ".h", ".cpp", ".hpp", ".swift"].includes(ext)) {
		patterns.push(/\b(?:class|interface|struct|enum|record)\s+(\w+)/g, /\b(?:fn|func)\s+(\w+)/g);
	}
	for (const re of patterns) {
		let m;
		while ((m = re.exec(text)) !== null) push(m[1], m.index);
	}
	return out;
}

function extractRawImports(text, ext) {
	const out = [];
	if ([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte"].includes(ext)) {
		for (const re of [/\bfrom\s+["']([^"']+)["']/g, /\brequire\(\s*["']([^"']+)["']\s*\)/g, /\bimport\(\s*["']([^"']+)["']\s*\)/g]) {
			let m;
			while ((m = re.exec(text)) !== null) if (m[1].startsWith(".")) out.push(m[1]);
		}
	} else if (ext === ".py") {
		const matches = [...text.matchAll(/^[ \t]*from\s+(\.+[\w.]*)\s+import/gm)];
		for (const m of matches) if (m[1].startsWith(".")) out.push(m[1]);
	}
	return uniq(out);
}

function parseSource(text, ext) {
	return { symbols: extractSymbols(text, ext), imports: extractRawImports(text, ext) };
}

function resolveImportTarget(spec, fromExt, rel, fileRels) {
	if (!spec || !spec.startsWith(".")) return null;
	if (fromExt === ".py") {
		const dots = (spec.match(/^\.+/) || [""])[0].length;
		let base = dirOf(rel);
		for (let i = 1; i < dots; i++) base = dirOf(base);
		const rest = spec.slice(dots).replace(/\./g, "/");
		let target = path.posix.normalize(path.posix.join(base || ".", rest || "."));
		if (target === ".") target = "";
		const candidates = [target, target ? `${target}.py` : "", path.posix.join(target || ".", "__init__.py")];
		for (const c of candidates) if (c && fileRels.has(c)) return c;
		return null;
	}
	const dir = dirOf(rel);
	const target = path.posix.normalize(path.posix.join(dir || ".", spec));
	const exts = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".json"];
	const candidates = [target, ...exts.map((e) => target + e)];
	for (const e of [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]) {
		candidates.push(`${target}/index${e}`);
	}
	for (const c of candidates) if (fileRels.has(c)) return c;
	return null;
}

async function readCodePrefix(abs) {
	try {
		const fh = await fs.open(abs, "r");
		try {
			const buf = Buffer.alloc(MAX_PARSE_BYTES);
			const { bytesRead } = await fh.read(buf, 0, MAX_PARSE_BYTES, 0);
			const slice = buf.subarray(0, bytesRead);
			const text = slice.toString("utf8");
			const hash = createHash("sha256").update(slice).digest("hex").slice(0, 20);
			return { text, hash };
		} finally { await fh.close(); }
	} catch {
		return { text: "", hash: null };
	}
}

function fileSignature(f) {
	return `${f.rel}:${f.size}:${f.hash ?? `m${f.mtimeMs}`}`;
}

function dirHash(files) {
	return createHash("sha1")
		.update(files.map(fileSignature).join("\n"))
		.digest("hex").slice(0, 16);
}

function compactSymbols(list, max = 6) {
	if (!list || list.length === 0) return "";
	const names = list.map((s) => (typeof s === "string" ? s : `${s.name}@${s.line ?? "?"}`));
	const shown = names.slice(0, max).join(", ");
	return names.length > max ? `${shown}, +${names.length - max}` : shown;
}

function symbolNames(list) {
	return (list || []).map((s) => (typeof s === "string" ? s : s.name)).join(" ");
}

export async function buildIndex(cwd, { save = true } = {}) {
	const root = path.resolve(cwd);
	const stateDir = path.join(root, ".scode");
	const cachePath = path.join(stateDir, "cache.json");
	const walkRes = await walk(root);
	const allFiles = walkRes.files;
	const fileRels = new Set(allFiles.map((f) => f.rel));
	const dirs = new Map();
	for (const f of allFiles) {
		const d = dirOf(f.rel);
		if (!dirs.has(d)) dirs.set(d, []);
		dirs.get(d).push(f);
	}
	for (const d of walkRes.dirs) if (!dirs.has(d)) dirs.set(d, []);

	let old = { dirs: {} };
	try { old = JSON.parse(await fs.readFile(cachePath, "utf8")); } catch {}
	const oldDirs = old.version === INDEX_VERSION ? (old.dirs || {}) : {};
	const oldParse = old.version === INDEX_VERSION && old.parseCache ? old.parseCache : {};
	const parseCache = {};
	const nextDirs = {};
	const stats = {
		dirs: dirs.size,
		files: allFiles.length,
		dirHits: 0,
		dirMisses: 0,
		parseHits: 0,
		parseMisses: 0,
	};
	const fileSymbols = new Map();
	const fileImports = new Map();

	for (const [dir, files] of dirs) {
		// Hash code file prefixes first; content hash (not mtime) drives freshness.
		const prepared = [];
		for (const f of files) {
			const ext = extOf(f.rel);
			let hash = null;
			let text = null;
			if (CODE_EXT.has(ext)) {
				const r = await readCodePrefix(path.join(root, f.rel));
				hash = r.hash;
				text = r.text;
			}
			prepared.push({ file: f.rel, size: f.size, ext, hash, mtimeMs: f.mtimeMs, _text: text });
		}
		const h = dirHash(prepared);
		const prev = oldDirs[dir];
		let entries;
		if (prev && prev.hash === h && Array.isArray(prev.entries)) {
			entries = prev.entries;
			stats.dirHits += 1;
		} else {
			stats.dirMisses += 1;
			entries = [];
			for (const p of prepared) {
				if (CODE_EXT.has(p.ext) && p.hash) {
					const key = `${p.ext}:${p.hash}`;
					let parsed = parseCache[key] || oldParse[key];
					if (parsed && Array.isArray(parsed.symbols) && Array.isArray(parsed.imports)) {
						stats.parseHits += 1;
					} else {
						parsed = parseSource(p._text, p.ext);
						stats.parseMisses += 1;
					}
					parseCache[key] = parsed;
					entries.push({
						file: p.file,
						size: p.size,
						ext: p.ext,
						hash: p.hash,
						symbols: parsed.symbols,
						imports: parsed.imports,
					});
				} else {
					entries.push({
						file: p.file,
						size: p.size,
						ext: p.ext,
						hash: p.hash || null,
						symbols: [],
						imports: [],
					});
				}
			}
		}
		nextDirs[dir] = { hash: h, entries };
	}

	// If a directory was reused wholesale, still carry its parseCache entries
	// forward so later edits do not re-parse unchanged files.
	for (const d of Object.values(nextDirs)) {
		for (const e of d.entries) {
			if (e.hash) {
				const key = `${e.ext}:${e.hash}`;
				if (!parseCache[key] && oldParse[key]) parseCache[key] = oldParse[key];
			}
		}
	}

	const importedByOutside = new Set();
	const localImportsByFile = new Map();
	for (const dir of Object.keys(nextDirs)) {
		for (const e of nextDirs[dir].entries) {
			fileSymbols.set(e.file, e.symbols || []);
			const resolved = [];
			for (const spec of e.imports || []) {
				const t = resolveImportTarget(spec, e.ext, e.file, fileRels);
				if (t) resolved.push(t);
			}
			localImportsByFile.set(e.file, resolved);
			for (const t of resolved) {
				if (dirOf(t) !== dirOf(e.file)) importedByOutside.add(t);
			}
		}
	}

	const dirStatus = new Map();
	const dirLines = new Map();
	for (const dir of Object.keys(nextDirs).sort()) {
		const entries = [...nextDirs[dir].entries].sort((a, b) => a.file.localeCompare(b.file));
		const lines = [];
		let worst = 0;
		for (const e of entries) {
			const deps = localImportsByFile.get(e.file) || [];
			let status = "green";
			if (importedByOutside.has(e.file)) status = "red";
			else if (deps.length > 0 || (e.symbols && e.symbols.length > 0) || (e.ext && e.ext !== ".md" && e.ext !== ".json")) status = "yellow";
			if (e.ext && e.size > 200 * 1024) status = status === "green" ? "yellow" : status;
			const rank = status === "red" ? 2 : status === "yellow" ? 1 : 0;
			if (rank > worst) worst = rank;
			const base = path.posix.basename(e.file);
			const syms = compactSymbols(e.symbols, 5);
			const imp = deps.length ? ` -> ${deps.slice(0, 3).map((x) => path.posix.basename(x)).join(", ")}${deps.length > 3 ? "+" : ""}` : "";
			const line = syms ? `${base} [${status}]: ${syms}${imp}` : `${base} [${status}]${imp}`;
			lines.push(line);
		}
		const st = worst === 2 ? "red" : worst === 1 ? "yellow" : "green";
		dirStatus.set(dir, st);
		const header = `[${st}] ${dir || "."}/ (${entries.length} files)`;
		const shown = lines.slice(0, 40);
		const more = lines.length > shown.length ? [`… +${lines.length - shown.length} more files`] : [];
		dirLines.set(dir, [header, ...shown.map((l) => `- ${l}`), ...more].join("\n"));
	}

	const rootLines = [
		"# SCode map (auto-generated; read on demand)",
		"# status: green=standalone, yellow=has local deps/symbols, red=imported from another dir",
		"# symbols show name@line (1-based) so you can read only the exact lines you need",
		"",
	];
	for (const dir of [...dirs.keys()].sort()) {
		const entries = nextDirs[dir].entries;
		if (entries.length === 0 && dir === "") continue;
		const names = entries.slice(0, 6).map((e) => path.posix.basename(e.file)).join(", ");
		const more = entries.length > 6 ? ` +${entries.length - 6}` : "";
		rootLines.push(`- ${dir || "."}/ [${dirStatus.get(dir) || "green"}] (${entries.length}): ${names}${more}`);
	}

	const fingerprint = createHash("sha1")
		.update(Object.keys(nextDirs).sort().map((d) => `${d}:${nextDirs[d].hash}`).join("\n"))
		.digest("hex").slice(0, 16);
	const index = {
		version: INDEX_VERSION,
		generatedAt: new Date().toISOString(),
		fingerprint,
		dirs: nextDirs,
		dirStatus: Object.fromEntries(dirStatus),
		importedByOutside: [...importedByOutside],
	};
	const cachePayload = {
		version: INDEX_VERSION,
		generatedAt: index.generatedAt,
		fingerprint,
		dirs: nextDirs,
		dirStatus: index.dirStatus,
		importedByOutside: index.importedByOutside,
		parseCache,
	};
	const rootMap = rootLines.join("\n");
	if (save) {
		try {
			await fs.mkdir(stateDir, { recursive: true });
			const tmpCache = `${cachePath}.tmp-${process.pid}`;
			await fs.writeFile(tmpCache, JSON.stringify(cachePayload), "utf8");
			await fs.rename(tmpCache, cachePath);
			await fs.writeFile(path.join(stateDir, "MAP.md"), rootMap + "\n", "utf8");
		} catch { /* read-only project: lookup still works from memory */ }
	}
	return { root, index, rootMap, dirLines, fileSymbols, localImportsByFile, stats };
}

function textResult(text) {
	return text.length > 6500 ? text.slice(0, 6400) + "\n… [map truncated; ask for a specific dir]" : text;
}

const SEARCH_EXT = new Set([
	...CODE_EXT, ".json", ".md", ".txt", ".yaml", ".yml", ".toml", ".xml", ".html", ".htm",
	".css", ".scss", ".less", ".sql", ".sh", ".bash", ".zsh", ".ini", ".cfg", ".conf",
	".graphql", ".gql", ".proto", ".dockerfile", ".tf", ".vue", ".svelte",
]);
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const SEARCH_CACHE_MAX = 40;
const searchCache = new Map();

function resolveSearchDir(indexDirs, dir) {
	if (dir === undefined || dir === null || String(dir).trim() === "") return "";
	let d = String(dir).trim().replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
	d = d === "." ? "" : d;
	if (Object.prototype.hasOwnProperty.call(indexDirs, d)) return d;
	const suffix = Object.keys(indexDirs).filter((k) => k === d || k.endsWith("/" + d));
	if (suffix.length === 1) return suffix[0];
	const prefix = Object.keys(indexDirs).filter((k) => k === d || k.startsWith(d + "/"));
	if (prefix.length >= 1) return d;
	return d;
}

function enclosingSymbol(symbols, line) {
	let best = null;
	for (const s of symbols || []) {
		if (typeof s === "object" && s.line <= line) best = s;
	}
	return best ? `${best.name}@${best.line}` : "";
}

/**
 * Content search over indexed files (one-call locate protocol). Plain substring
 * (case-insensitive) by default; supports /regex/flags when regex=true or the
 * pattern is wrapped in /.../flags. Results are cached in-process by index
 * fingerprint + query so repeats are cheap.
 */
export async function searchContent(cwd, { pattern, dir, limit = 30, regex = false } = {}) {
	const rawPattern = String(pattern ?? "").trim();
	if (!rawPattern) return "Empty content search pattern.";
	const built = await buildIndex(cwd, { save: true });
	const { index } = built;
	const dirKey = resolveSearchDir(index.dirs, dir);
	const maxHits = Math.max(1, Math.min(Number(limit) || 30, 60));
	let source = rawPattern;
	let flags = "i";
	let rx;
	if (regex || /^\/.*\/[gimsuy]*$/.test(rawPattern)) {
		const m = /^\/(.*)\/([gimsuy]*)$/.exec(rawPattern);
		if (m) {
			source = m[1];
			flags = m[2] || "";
		}
		try {
			rx = new RegExp(source, flags.replace("g", ""));
		} catch (error) {
			return `Invalid regex "${rawPattern}": ${error?.message || error}`;
		}
	} else {
		const esc = rawPattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		rx = new RegExp(esc, "i");
	}
	const cacheKey = `${built.index.fingerprint}|${dirKey}|${regex ? "re" : "lit"}:${source}:${flags}|${maxHits}`;
	const cached = searchCache.get(cacheKey);
	if (cached) return cached;

	const files = [];
	for (const [d, info] of Object.entries(index.dirs)) {
		if (dirKey && !(d === dirKey || d.startsWith(dirKey + "/"))) continue;
		for (const e of info.entries) {
			if (!SEARCH_EXT.has(e.ext)) continue;
			if (e.size > MAX_SEARCH_FILE_BYTES) continue;
			files.push(e);
		}
	}
	files.sort((a, b) => a.file.localeCompare(b.file));
	const hits = [];
	const filesWithHits = new Set();
	let scanned = 0;
	for (const e of files) {
		if (hits.length >= maxHits) break;
		let text;
		try {
			text = await fs.readFile(path.join(built.root, e.file), "utf8");
		} catch {
			continue;
		}
		if (text.includes("\u0000")) continue;
		scanned += 1;
		const lines = text.split(/\r?\n/);
		let perFile = 0;
		for (let i = 0; i < lines.length && hits.length < maxHits && perFile < 5; i++) {
			if (!rx.test(lines[i])) continue;
			const lineNo = i + 1;
			const preview = lines[i].trim().replace(/\s+/g, " ").slice(0, 160);
			const sym = enclosingSymbol(e.symbols, lineNo);
			hits.push(`- ${e.file}:${lineNo}${sym ? ` [${sym}]` : ""}: ${preview}`);
			filesWithHits.add(e.file);
			perFile += 1;
		}
	}
	let out;
	if (hits.length === 0) {
		out = `No content matches for "${rawPattern}"${dirKey ? ` in ${dirKey}/` : ""} (scanned ${scanned} files). Try a shorter term or scode_map query for names.`;
	} else {
		const more = hits.length >= maxHits ? `\n… capped at ${maxHits} matches; add dir/glob or a more specific pattern` : "";
		out = `Content matches for "${rawPattern}" (${hits.length}${hits.length >= maxHits ? "+" : ""} in ${filesWithHits.size} files, scanned ${scanned}):\n` +
			hits.join("\n") + more +
			`\nRead only the exact lines (offset=line-3, limit=~15); do not scan the whole repo.`;
	}
	out = textResult(out);
	if (searchCache.size >= SEARCH_CACHE_MAX) {
		const first = searchCache.keys().next().value;
		if (first !== undefined) searchCache.delete(first);
	}
	searchCache.set(cacheKey, out);
	return out;
}

export function clearSearchCache() {
	searchCache.clear();
}

export async function lookup(cwd, { dir, query, content, regex } = {}) {
	if (content !== undefined && content !== null && String(content).trim() !== "") {
		return searchContent(cwd, { pattern: String(content), dir, regex });
	}
	const built = await buildIndex(cwd, { save: true });
	const { rootMap, dirLines, index, fileSymbols } = built;
	if (query && query.trim()) {
		const q = query.trim().toLowerCase();
		const terms = q.split(/\s+/).filter(Boolean);
		const hits = [];
		const seen = new Set();
		for (const [dirKey, d] of Object.entries(index.dirs)) {
			for (const e of d.entries) {
				const rel = e.file.toLowerCase();
				const syms = symbolNames(e.symbols).toLowerCase();
				let score = 0;
				for (const t of terms) {
					if (rel.includes(t)) score += 3;
					if (syms.includes(t)) score += 2;
				}
				if (score > 0 && !seen.has(e.file)) {
					seen.add(e.file);
					const st = index.dirStatus[dirKey] || "green";
					hits.push({ score, line: `${e.file} [${st}]: ${compactSymbols(e.symbols, 6) || "(no symbols)"}` });
				}
			}
		}
		hits.sort((a, b) => b.score - a.score || a.line.localeCompare(b.line));
		if (hits.length === 0) return `No files or symbols match "${query}". Try a shorter term or a dir lookup.`;
		return textResult(
			`Matches for "${query}" (${hits.length}):\n` +
			hits.slice(0, 25).map((h) => `- ${h.line}`).join("\n") +
			`\nUse scode_map(dir="<dir>") for the folder index, then read only the lines you need.`,
		);
	}
	if (dir !== undefined && dir !== null && String(dir).trim() !== "") {
		let d = String(dir).trim().replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
		d = d === "." ? "" : d;
		// `dir: "."` means the project root overview (all folders), not only
		// the files directly under the root directory.
		if (d === "") return textResult(rootMap || "No files indexed.");
		if (!dirLines.has(d)) {
			const suffix = [...dirLines.keys()].filter((k) => k === d || k.endsWith("/" + d) || k.startsWith(d + "/"));
			if (suffix.length === 1) d = suffix[0];
			else if (suffix.length > 1) {
				return `Ambiguous dir "${dir}". Options:\n` + suffix.slice(0, 20).map((k) => `- ${k || "."}`).join("\n");
			} else {
				return `Directory "${dir}" not found. Root map:\n` + textResult(rootMap);
			}
		}
		return textResult(dirLines.get(d));
	}
	return textResult(rootMap || "No files indexed.");
}

// CLI: node scode-index.mjs [dir] | [--query term] [--cwd path] [--build]
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
	const args = process.argv.slice(2);
	let cwd = process.cwd();
	let dir;
	let query;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--cwd") cwd = args[++i];
		else if (args[i] === "--query" || args[i] === "-q") query = args[++i];
		else if (args[i] === "--build") { /* just build */ }
		else if (!dir && !args[i].startsWith("-")) dir = args[i];
	}
	const out = args.includes("--build") && !dir && !query
		? (await buildIndex(cwd, { save: true })).rootMap
		: await lookup(cwd, { dir, query });
	process.stdout.write(out + "\n");
}
