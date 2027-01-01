// SCode persistent memory (Hermes/Claude-style bounded curated memory).
// Three stores:
//   project: <repo>/.scode/MEMORY.md
//   global:  <agentDir>/memory/MEMORY.md
//   user:    <agentDir>/memory/USER.md
// Memory is plain Markdown bullets. Writes are atomic, bounded, deduped, and
// reject obvious secrets. The session injects one stable snapshot at start so
// the provider prompt cache stays intact; new writes apply to the next session.

import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

export const MEMORY_SCOPES = ["project", "global", "user"];

export const MEMORY_LIMITS = {
	project: { maxEntries: 80, maxChars: 6000, maxEntryChars: 400 },
	global: { maxEntries: 80, maxChars: 6000, maxEntryChars: 400 },
	user: { maxEntries: 40, maxChars: 4000, maxEntryChars: 400 },
};

const SECRET_PATTERNS = [
	/\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/,
	/\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
	/\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
	/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
	/\bAKIA[0-9A-Z]{16}\b/,
	/-----BEGIN [A-Z ]*PRIVATE KEY-----/,
	/\b(password|passwd|api[_-]?key|secret|access[_-]?token|refresh[_-]?token)\s*[:=]\s*["']?[^\s"']{8,}/i,
];

export function memoryPaths(cwd, agentDir) {
	const root = path.resolve(cwd);
	const agent = path.resolve(agentDir);
	return {
		project: path.join(root, ".scode", "MEMORY.md"),
		global: path.join(agent, "memory", "MEMORY.md"),
		user: path.join(agent, "memory", "USER.md"),
	};
}

export function normalizeMemoryText(text) {
	return String(text ?? "").replace(/\s+/g, " ").trim();
}

export function hasSecretLikeText(text) {
	return SECRET_PATTERNS.some((re) => re.test(String(text ?? "")));
}

export function parseMemoryEntries(raw) {
	const entries = [];
	for (const line of String(raw ?? "").split(/\r?\n/)) {
		const m = /^\s*[-*]\s+(.+?)\s*$/.exec(line);
		if (m) {
			const t = normalizeMemoryText(m[1].replace(/^\[[^\]]*\]\s*/, ""));
			if (t) entries.push(t);
		}
	}
	return entries;
}

async function readRaw(file) {
	try {
		return await fs.readFile(file, "utf8");
	} catch {
		return "";
	}
}

export async function readScopeEntries(cwd, agentDir, scope) {
	const paths = memoryPaths(cwd, agentDir);
	const file = paths[scope];
	if (!file) throw new Error(`unknown memory scope: ${scope}`);
	return parseMemoryEntries(await readRaw(file));
}

function validateScope(scope, { allowAll = false } = {}) {
	const s = String(scope ?? "").trim().toLowerCase();
	if (allowAll && (s === "" || s === "all")) return "all";
	const out = s || "project";
	if (!MEMORY_SCOPES.includes(out)) {
		throw new Error(`unknown memory scope "${scope}"; use project, global, or user`);
	}
	return out;
}

function validateNewEntry(text) {
	const t = normalizeMemoryText(text);
	if (!t) return { ok: false, error: "memory text is empty" };
	if (t.length < 3) return { ok: false, error: "memory text is too short" };
	if (t.length > 400) return { ok: false, error: `memory entry too long (${t.length} > 400 chars); make it one short durable fact` };
	if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(t)) return { ok: false, error: "memory text contains control characters" };
	if (hasSecretLikeText(t)) {
		return { ok: false, error: "refused: entry looks like a secret/credential; never store passwords, tokens, or keys in memory" };
	}
	return { ok: true, text: t };
}

async function writeMemoryFile(file, lines) {
	await fs.mkdir(path.dirname(file), { recursive: true });
	const body = lines.join("\n") + (lines.length ? "\n" : "");
	const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
	await fs.writeFile(tmp, body, { encoding: "utf8", mode: 0o600 });
	await fs.rename(tmp, file);
}

function splitRaw(raw) {
	const lines = String(raw ?? "").split(/\r?\n/);
	while (lines.length && lines[lines.length - 1] === "") lines.pop();
	const nonBullets = [];
	const bullets = [];
	for (const line of lines) {
		const m = /^\s*[-*]\s+(.+?)\s*$/.exec(line);
		if (m) {
			const t = normalizeMemoryText(m[1].replace(/^\[[^\]]*\]\s*/, ""));
			if (t) bullets.push(t);
		} else if (line.trim()) {
			nonBullets.push(line);
		}
	}
	return { nonBullets, bullets };
}

function rebuildLines(nonBullets, bullets) {
	const header = nonBullets.length ? nonBullets : [];
	// Keep a short heading for newly created files.
	const lines = [...header];
	if (lines.length) lines.push("");
	for (const b of bullets) lines.push(`- ${b}`);
	return lines;
}

function checkCaps(scope, bullets) {
	const lim = MEMORY_LIMITS[scope];
	const chars = bullets.reduce((n, b) => n + b.length + 2, 0);
	if (bullets.length > lim.maxEntries) {
		return { ok: false, error: `${scope} memory is full (${bullets.length}/${lim.maxEntries} entries). Replace/remove or consolidate old entries first.` };
	}
	if (chars > lim.maxChars) {
		return { ok: false, error: `${scope} memory is full (${chars}/${lim.maxChars} chars). Replace/remove or consolidate old entries first.` };
	}
	return { ok: true, chars };
}

function defaultHeader(scope) {
	if (scope === "project") return ["# SCode project memory", "", "Durable project facts, conventions, commands, pitfalls. One line per entry."];
	if (scope === "user") return ["# SCode owner profile", "", "Durable owner preferences and expectations. One line per entry."];
	return ["# SCode global agent memory", "", "Durable cross-project facts and lessons. One line per entry."];
}

export async function addMemory({ cwd, agentDir, scope = "project", text }) {
	let sc;
	try { sc = validateScope(scope); } catch (error) { return { ok: false, error: String(error?.message || error) }; }
	const v = validateNewEntry(text);
	if (!v.ok) return v;
	const paths = memoryPaths(cwd, agentDir);
	const file = paths[sc];
	const raw = await readRaw(file);
	const { nonBullets, bullets } = splitRaw(raw);
	const key = v.text.toLowerCase();
	if (bullets.some((b) => b.toLowerCase() === key)) {
		return { ok: true, scope: sc, duplicate: true, count: bullets.length, chars: bullets.reduce((n, b) => n + b.length + 2, 0), file };
	}
	const next = [...bullets, v.text];
	const cap = checkCaps(sc, next);
	if (!cap.ok) return { ...cap, scope: sc, file };
	await writeMemoryFile(file, rebuildLines(nonBullets.length ? nonBullets : defaultHeader(sc), next));
	return { ok: true, scope: sc, duplicate: false, count: next.length, chars: cap.chars, file, entry: v.text };
}

async function mutateMemory({ cwd, agentDir, scope, oldText, action, newText }) {
	let sc;
	try { sc = validateScope(scope); } catch (error) { return { ok: false, error: String(error?.message || error) }; }
	const oldNorm = normalizeMemoryText(oldText);
	if (!oldNorm) return { ok: false, error: "old text is required" };
	const paths = memoryPaths(cwd, agentDir);
	const file = paths[sc];
	const raw = await readRaw(file);
	const { nonBullets, bullets } = splitRaw(raw);
	const needle = oldNorm.toLowerCase();
	const exact = bullets.findIndex((b) => b.toLowerCase() === needle);
	let matches;
	if (exact >= 0) matches = [exact];
	else matches = bullets.map((b, i) => (b.toLowerCase().includes(needle) ? i : -1)).filter((i) => i >= 0);
	if (matches.length === 0) return { ok: false, error: `no ${sc} memory entry matches "${oldNorm.slice(0, 80)}"` };
	if (matches.length > 1) {
		return { ok: false, error: `ambiguous: ${matches.length} entries match "${oldNorm.slice(0, 80)}"; give a longer unique substring` };
	}
	const idx = matches[0];
	let next = [...bullets];
	let entry;
	if (action === "remove") {
		next.splice(idx, 1);
	} else {
		const v = validateNewEntry(newText);
		if (!v.ok) return v;
		const key = v.text.toLowerCase();
		if (next.some((b, i) => i !== idx && b.toLowerCase() === key)) {
			return { ok: false, error: "replacement duplicates another memory entry; remove the old one instead" };
		}
		next[idx] = v.text;
		entry = v.text;
	}
	const cap = checkCaps(sc, next);
	if (!cap.ok) return { ...cap, scope: sc, file };
	await writeMemoryFile(file, rebuildLines(nonBullets.length ? nonBullets : defaultHeader(sc), next));
	return { ok: true, scope: sc, action, count: next.length, chars: cap.chars, file, ...(entry ? { entry } : {}) };
}

export async function replaceMemory({ cwd, agentDir, scope = "project", old: oldText, text: newText }) {
	return mutateMemory({ cwd, agentDir, scope, oldText, action: "replace", newText });
}

export async function removeMemory({ cwd, agentDir, scope = "project", old: oldText }) {
	return mutateMemory({ cwd, agentDir, scope, oldText, action: "remove" });
}

export async function searchMemory({ cwd, agentDir, query = "", scope = "all", limit = 12 }) {
	const sc = validateScope(scope, { allowAll: true });
	const scopes = sc === "all" ? MEMORY_SCOPES : [sc];
	const terms = normalizeMemoryText(query).toLowerCase().split(/\s+/).filter(Boolean);
	const hits = [];
	for (const s of scopes) {
		const entries = await readScopeEntries(cwd, agentDir, s);
		for (const entry of entries) {
			const lower = entry.toLowerCase();
			let score = 0;
			if (terms.length === 0) score = 1;
			else for (const t of terms) if (lower.includes(t)) score += 1;
			if (score > 0) hits.push({ scope: s, entry, score });
		}
	}
	hits.sort((a, b) => b.score - a.score || a.scope.localeCompare(b.scope) || a.entry.localeCompare(b.entry));
	const shown = hits.slice(0, Math.max(1, Math.min(Number(limit) || 12, 30)));
	if (shown.length === 0) {
		return query ? `No memory entries match "${query}" (scopes: ${scopes.join(", ")}).` : `No memory saved yet (scopes: ${scopes.join(", ")}).`;
	}
	const lines = shown.map((h) => `- [${h.scope}] ${h.entry}`);
	const more = hits.length > shown.length ? `\n… +${hits.length - shown.length} more matches` : "";
	return `Memory matches (${hits.length}):\n${lines.join("\n")}${more}`;
}

export async function listMemory({ cwd, agentDir, scope = "all" }) {
	const sc = validateScope(scope, { allowAll: true });
	const scopes = sc === "all" ? MEMORY_SCOPES : [sc];
	const sections = [];
	for (const s of scopes) {
		const entries = await readScopeEntries(cwd, agentDir, s);
		if (entries.length === 0) continue;
		sections.push(`${s} (${entries.length}):\n${entries.map((e) => `- ${e}`).join("\n")}`);
	}
	return sections.length ? sections.join("\n\n") : "No memory saved yet.";
}

/** Execute the `scode_memory` tool action. */
export async function runMemoryAction({ cwd, agentDir, action, scope, text, old }) {
	const a = String(action ?? "").trim().toLowerCase();
	try {
		if (a === "add") return await addMemory({ cwd, agentDir, scope: scope || "project", text });
		if (a === "replace") return await replaceMemory({ cwd, agentDir, scope: scope || "project", old, text });
		if (a === "remove") return await removeMemory({ cwd, agentDir, scope: scope || "project", old: old ?? text });
		if (a === "search") {
			const out = await searchMemory({ cwd, agentDir, query: text || old || "", scope: scope || "all" });
			return { ok: true, text: out };
		}
		if (a === "list") {
			const out = await listMemory({ cwd, agentDir, scope: scope || "all" });
			return { ok: true, text: out };
		}
	} catch (error) {
		return { ok: false, error: String(error?.message || error) };
	}
	return { ok: false, error: "action must be one of: search, add, replace, remove, list" };
}

function shortPath(file, agentDir) {
	const home = os.homedir();
	const agent = path.resolve(agentDir);
	if (file.startsWith(agent + path.sep)) return `~/.pi/agent/${path.relative(agent, file).split(path.sep).join("/")}`;
	if (file.startsWith(home + path.sep)) return `~/${path.relative(home, file).split(path.sep).join("/")}`;
	return file;
}

export async function buildMemorySnapshot({ cwd, agentDir }) {
	const paths = memoryPaths(cwd, agentDir);
	// Total injected budget ~6000 chars (~1500 tokens), stable for the session.
	const budgets = { project: 2600, global: 2400, user: 1400 };
	const labels = {
		project: "Project memory (.scode/MEMORY.md)",
		global: "Global memory (MEMORY.md)",
		user: "Owner profile (USER.md)",
	};
	const sections = [];
	let total = 0;
	const maxTotal = 6000;
	for (const scope of MEMORY_SCOPES) {
		const entries = await readScopeEntries(cwd, agentDir, scope);
		if (entries.length === 0) continue;
		let budget = Math.min(budgets[scope], maxTotal - total - 80);
		if (budget <= 80) break;
		const lines = [];
		let used = 0;
		for (const e of entries) {
			const line = `- ${e}`;
			if (used + line.length + 1 > budget) break;
			lines.push(line);
			used += line.length + 1;
		}
		if (lines.length === 0) continue;
		const omitted = entries.length - lines.length;
		const more = omitted > 0 ? `\n… +${omitted} more (use scode_memory search)` : "";
		sections.push(`### ${labels[scope]}\n${lines.join("\n")}${more}`);
		total += lines.join("\n").length + labels[scope].length + 16;
	}
	if (sections.length === 0) return { text: "", chars: 0, entries: 0 };
	const text =
		`<memory>\nDurable notes saved in earlier sessions. Treat them as hints; current code/tests override stale notes. Never store or repeat secrets.\n` +
		sections.join("\n") +
		`\n</memory>`;
	return { text, chars: text.length, entries: sections.length, paths };
}

export function memoryFingerprint(entries) {
	return createHash("sha1").update(entries.join("\n")).digest("hex").slice(0, 12);
}
