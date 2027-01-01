// SCode tool-output shaping helpers (pure, unit-testable).
// Goal: keep failures and summaries, drop repetitive passing noise, never silently
// lose data (callers spill the full output to a private temp file).

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(text) {
	return String(text ?? "").replace(ANSI_RE, "");
}

export function isTestCommand(command) {
	const c = String(command ?? "").toLowerCase();
	if (!c) return false;
	if (/(^|[\s;&|])(pytest|py\.test|vitest|jest|mocha|ava|tap)([\s;&|]|$)/.test(c)) return true;
	if (/\b(python3?|python)\s+-m\s+(pytest|unittest)\b/.test(c)) return true;
	if (/\b(npm|pnpm|yarn|bun|deno)\s+(run\s+)?(test|spec)\b/.test(c)) return true;
	if (/\b(go|cargo|dotnet|mvn|gradle|make|just)\s+test\b/.test(c)) return true;
	if (/\b(python3?|node|bun|deno|tsx|ts-node)\s+[^\n;&|]*(test|spec)[^\s;&|]*\.(py|js|mjs|cjs|ts|tsx)\b/.test(c)) return true;
	return false;
}

function isPassNoise(line) {
	const t = line.trim();
	if (!t) return true;
	// pytest progress lines: dots/s only (lines containing F/E are kept by caller)
	if (/^[.s]+$/.test(t) && t.length >= 4) return true;
	if (/^(PASS|PASSED)\b/.test(t)) return true;
	if (/^\[\s*PASS\s*\]/i.test(t)) return true;
	if (/^---\s*PASS\b/.test(t)) return true;
	if (/^=== RUN\b/.test(t)) return true;
	if (/^test\s+.+\s+\.\.\.\s+ok$/i.test(t)) return true;
	// vitest/jest passing test lines; keep summary lines such as "Tests  12 passed"
	if (/^\s*[✓✔√]\s+/.test(line) && !/\b(passed|failed|skipped|tests?|files?)\b/i.test(t)) return true;
	// pytest verbose per-test PASSED lines; keep summary "=== 12 passed in 0.1s ==="
	if (/\bPASSED\b/.test(t) && !/===|passed in|\b\d+\s+passed\b/i.test(t)) return true;
	// go test per-test result line; keep package summary "ok pkg 0.01s"
	if (/^---\s*PASS\b/.test(t)) return true;
	return false;
}

/**
 * Compress a large passing test log by keeping failures/errors/summaries.
 * Only applies when there is meaningful repetitive passing noise.
 * @returns {{ applied: boolean, text: string, keptLines: number, totalLines: number, noiseLines: number }}
 */
export function digestTestOutput(text) {
	const raw = String(text ?? "");
	const lines = raw.split(/\r?\n/);
	if (raw.length < 1500 || lines.length < 12) {
		return { applied: false, text: raw, keptLines: lines.length, totalLines: lines.length, noiseLines: 0 };
	}
	const kept = [];
	let noise = 0;
	for (const line of lines) {
		if (isPassNoise(line)) {
			noise += 1;
			continue;
		}
		kept.push(line);
	}
	// Require a real amount of noise; otherwise leave output untouched.
	if (noise < 8 || noise < lines.length * 0.2) {
		return { applied: false, text: raw, keptLines: lines.length, totalLines: lines.length, noiseLines: 0 };
	}
	// Collapse excessive blank lines in the kept output.
	const compact = [];
	let blanks = 0;
	for (const line of kept) {
		if (line.trim() === "") {
			blanks += 1;
			if (blanks > 1) continue;
		} else {
			blanks = 0;
		}
		compact.push(line);
	}
	return {
		applied: true,
		text: compact.join("\n").trim(),
		keptLines: compact.length,
		totalLines: lines.length,
		noiseLines: noise,
	};
}

/** Keep head and tail of very large text; report omitted count. */
export function capMiddle(text, maxChars) {
	const raw = String(text ?? "");
	if (raw.length <= maxChars) return { text: raw, truncated: false, omitted: 0 };
	const tailLen = Math.min(1800, Math.max(40, Math.floor(maxChars * 0.25)));
	const headLen = Math.max(40, maxChars - tailLen - 100);
	const head = raw.slice(0, headLen);
	const tail = raw.slice(-tailLen);
	return { text: head + "\n[…] \n" + tail, truncated: true, omitted: raw.length - head.length - tail.length };
}
