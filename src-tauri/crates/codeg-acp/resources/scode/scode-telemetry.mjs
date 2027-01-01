// SCode observability: local-only, append-only JSONL telemetry.
// Never writes prompt text, tool input/output, file contents, or provider payloads.
// Only safe metadata (ids, decisions, counts, usage, tool names, error summaries)
// is recorded; free-text errors are redacted before writing.

import { appendFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

const DISABLED = process.env.SCODE_TELEMETRY === "0";

export function telemetryDir() {
	return process.env.SCODE_TELEMETRY_DIR || path.join(os.homedir(), ".local", "state", "scode", "telemetry");
}

export function telemetryFile() {
	return path.join(telemetryDir(), "events.jsonl");
}

const REDACTIONS = [
	[/\b(sk-[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,})\b/g, "[redacted-key]"],
	[/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]"],
	[/((?:api[_-]?key|token|secret|password|passwd|authorization|auth)\s*[=:]\s*["']?)[^\s"'&,;]{4,}/gi, "$1[redacted]"],
	[/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[redacted-email]"],
];

export function redactSecrets(text, maxLen = 300) {
	let s = String(text ?? "");
	for (const [re, rep] of REDACTIONS) s = s.replace(re, rep);
	s = s.replace(/\s+/g, " ").trim();
	if (maxLen > 0 && s.length > maxLen) s = s.slice(0, maxLen) + "…";
	return s;
}

export function hashText(text) {
	return createHash("sha256").update(String(text ?? "")).digest("hex").slice(0, 16);
}

export function usageSummary(u) {
	const cost = Number(u?.cost?.total ?? 0);
	return {
		input: Number(u?.input ?? 0) || 0,
		output: Number(u?.output ?? 0) || 0,
		cacheRead: Number(u?.cacheRead ?? 0) || 0,
		cacheWrite: Number(u?.cacheWrite ?? 0) || 0,
		reasoning: Number(u?.reasoning ?? 0) || 0,
		totalTokens: Number(u?.totalTokens ?? 0) || 0,
		costUsd: Number.isFinite(cost) ? cost : 0,
	};
}

export function writeTelemetry(event, extra = {}) {
	if (DISABLED) return;
	try {
		const dir = telemetryDir();
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const record = {
			ts: new Date().toISOString(),
			source: extra.source || "scode-extension",
			...event,
		};
		appendFileSync(telemetryFile(), JSON.stringify(record) + "\n", { mode: 0o600 });
	} catch { /* observability must never break a session */ }
}
