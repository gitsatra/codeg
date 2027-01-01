// SCode Ultra Code helpers: toggling, verification/review gate, todo list,
// and child subagent JSONL parsing. Pure and unit-testable; the extension wires
// them to Pi hooks/processes.

import { isTestCommand } from "./scode-shape.mjs";

export function parseUltraCommand(args) {
	const a = String(args ?? "").trim().toLowerCase();
	if (!a || a === "status") return { action: "status" };
	if (["on", "true", "1", "enable", "enabled"].includes(a)) return { action: "set", on: true };
	if (["off", "false", "0", "disable", "disabled"].includes(a)) return { action: "set", on: false };
	return { action: "usage" };
}

export function ultraCommandUsage() {
	return "Usage: /scode-ultra [on|off|status] (or start with --ultra / SCODE_ULTRA=1)";
}

const CHECK_WORD = "(?:check|build|lint|typecheck|type-check|clippy|vet|verify|test)";

/** True for test/lint/typecheck/build/verify commands (the Ultra gate's "verification"). */
export function isVerifyCommand(command) {
	const raw = String(command ?? "").trim();
	if (!raw) return false;
	if (isTestCommand(raw)) return true;
	const c = raw.toLowerCase();
	if (/\bgit\s+diff\s+--check\b/.test(c)) return true;
	if (/(^|[\s;&|])(tsc|pyright|mypy|ruff|eslint|flake8|pylint|shellcheck|hadolint|pytest|vitest|jest)(\s|$)/.test(c)) return true;
	if (/\b(?:python3?|python|node|bun|deno|ruby|php|go|cargo|dotnet|mvn|gradle|swift|zig)\b[^\n;&|]*\b(?:-m\s+(?:compileall|py_compile)|--check|fmt|clippy|vet|check|build|lint|typecheck)\b/.test(c)) return true;
	if (/\b(?:npm|pnpm|yarn|bun|composer|mix|make|just|poetry|uv)\b[^\n;&|]*\b(?:run\s+)?(?:build|lint|typecheck|type-check|check|verify|test)\b/.test(c)) return true;
	if (/(^|[\s;&|])(bash|sh|zsh)\s+[^\n;&|]*(?:verify|check|test)[^\s;&|]*\.sh\b/.test(c)) return true;
	if (/(^|[\s;&|])\.?\/?[^\s;&|]*(?:scripts?|tests?)\/[^\s;&|]*(?:verify|check|test|run)[^\s;&|]*\.(?:sh|py|js|mjs)\b/.test(c)) return true;
	if (/(^|[\s;&|])\.\/[^\s;&|]*(?:verify|check|test)[^\s;&|]*\b/.test(c)) return true;
	if (/\b(?:scripts?\/verify|scripts?\/check|scripts?\/tests?\/run|verify|check)\.(?:sh|py|js|mjs)\b/.test(c)) return true;
	return false;
}

const RISKY_RE =
	/\b(auth\w*|login|password|permission\w*|security|secret\w*|encrypt\w*|payment\w*|billing|checkout|invoice|migrat\w*|schema|database|db\b|sql\b|production|deploy\w*|rollback|race condition|concurrency|deadlock|delete|drop\b|destructive|token limit|rate limit)\b|(احراز هویت|رمز|مجوز|امنیت|پرداخت|صورتحساب|مهاجرت|دیتابیس|پایگاه داده|پروداکشن|استقرار|حذف|رمزنگاری|همزمانی|رخداد)/i;

export function isRiskyTask(prompt) {
	return RISKY_RE.test(String(prompt ?? ""));
}

export function shouldRequireReview({ mode = "auto", edits = 0, changedFiles = 0, risky = false } = {}) {
	if (mode === "off") return false;
	if (mode === "required") return edits > 0;
	return edits >= 3 || changedFiles >= 2 || risky;
}

/**
 * Decide whether the Ultra gate should continue the run before it settles.
 * turn: { edits, checkValid, checkPassed, reviewValid }
 * opts: { maxAttempts, reviewMode, changedFiles, risky }
 */
/**
 * True when the last assistant message already states the self-review marker
 * ("self-review: ok"), so the gate does not spend another request asking for it.
 * entries: session entries ({type:"message", message:{role,content}} or bare messages).
 */
export function hasSelfReviewMarker(entries) {
	const list = Array.isArray(entries) ? entries : [];
	for (let i = list.length - 1; i >= 0; i -= 1) {
		const e = list[i];
		const msg = e?.message ?? e;
		if (!msg || !msg.role) continue;
		if (msg.role !== "assistant") return false;
		const c = msg.content;
		let text = "";
		if (typeof c === "string") text = c;
		else if (Array.isArray(c)) {
			text = c
				.filter((b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
				.map((b) => b.text)
				.join("\n");
		}
		return /self-review\s*:\s*ok/i.test(text);
	}
	return false;
}

export function gateDecision(turn, opts = {}) {
	const maxAttempts = Number.isFinite(Number(opts.maxAttempts)) ? Number(opts.maxAttempts) : 3;
	const attempts = Number(turn?.attempts ?? 0);
	if (!turn || Number(turn.edits ?? 0) <= 0) return null;
	if (attempts >= maxAttempts) return null;
	const asked = new Set(Array.isArray(opts.askedKinds) ? opts.askedKinds : []);
	if (!turn.checkValid) {
		if (asked.has("check")) return null;
		return {
			kind: "check",
			message:
				"Ultra gate: you changed files but have not run a verification check after the last edit. " +
				"Run the smallest relevant test/typecheck/lint/build now (capture failures honestly). " +
				"If no check exists in this project, say so and explain what you verified manually.",
		};
	}
	if (!turn.checkPassed) {
		if (asked.has("fix-check")) return null;
		return {
			kind: "fix-check",
			message:
				"Ultra gate: your last verification command failed. Fix the failure (or report the exact blocker honestly if it is outside scope); do not claim the task is done while checks fail.",
		};
	}
	const needReview = shouldRequireReview({
		mode: opts.reviewMode ?? "auto",
		edits: turn.edits,
		changedFiles: opts.changedFiles ?? 0,
		risky: !!opts.risky,
	});
	if (needReview && !turn.reviewValid) {
		if (asked.has("review")) return null;
		return {
			kind: "review",
			message:
				"Ultra gate: quick self-review only — using the edits/checks already in context, verify every stated requirement literally " +
				"(including new test functions/cases). Do not re-read files or re-run passing checks unless you suspect a real gap. " +
				"Fix real gaps if any; otherwise reply with a brief final summary ending 'self-review: ok'. " +
				'Use scode_agent mode "review" only if it is active and the change is large or high-risk where a fresh-context check is clearly warranted.',
		};
	}
	return null;
}

// ---- Todo list ----

function splitTodoDetail(raw) {
	const text = String(raw ?? "").trim();
	// Plan items are written as "task — concrete detail/acceptance check".
	const m = /^(.*?)\s+(?:—|::|\|)\s+(.+)$/.exec(text);
	if (m && m[1].trim()) return { text: m[1].trim(), detail: m[2].trim() };
	return { text, detail: undefined };
}

function parseTodoStatus(s) {
	const raw = String(s ?? "").trim();
	const m = /^\[([ xX>~-])\]\s*(.*)$/.exec(raw);
	if (m) {
		const mark = m[1].toLowerCase();
		const status = mark === "x" ? "done" : mark === ">" || mark === "~" || mark === "-" ? "in_progress" : "pending";
		const parts = splitTodoDetail(m[2]);
		return { text: parts.text, detail: parts.detail, status };
	}
	const parts = splitTodoDetail(raw);
	return { text: parts.text, detail: parts.detail, status: "pending" };
}

export function normalizeTodoItems(items, max = 25) {
	const out = [];
	for (const raw of Array.isArray(items) ? items : []) {
		const parsed =
			typeof raw === "string"
				? parseTodoStatus(raw)
				: {
						text: parseTodoStatus(raw?.text ?? "").text,
						detail: raw?.detail ?? parseTodoStatus(raw?.text ?? "").detail,
						status: ["pending", "in_progress", "done"].includes(raw?.status) ? raw.status : "pending",
					};
		const text = String(parsed.text ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
		if (!text) continue;
		const detail = parsed.detail ? String(parsed.detail).replace(/\s+/g, " ").trim().slice(0, 240) : undefined;
		out.push({ text, ...(detail ? { detail } : {}), status: parsed.status });
		if (out.length >= max) break;
	}
	return out;
}

export function renderTodo(items) {
	const list = normalizeTodoItems(items);
	if (list.length === 0) return "Todo list is empty.";
	const mark = (s) => (s === "done" ? "[x]" : s === "in_progress" ? "[>]" : "[ ]");
	const done = list.filter((i) => i.status === "done").length;
	const next = list.find((i) => i.status !== "done");
	const nextText = next ? `; next: #${list.indexOf(next) + 1} ${next.text}` : "; all done";
	return (
		`Todo (${done}/${list.length} done${nextText}):\n` +
		list.map((i, n) => `${n + 1}. ${mark(i.status)} ${i.text}${i.detail ? ` — ${i.detail}` : ""}`).join("\n")
	);
}

export function applyTodoAction(current, { action, items, text } = {}) {
	const cur = normalizeTodoItems(current);
	const a = String(action ?? "list").trim().toLowerCase();
	if (a === "list") return { ok: true, items: cur, text: renderTodo(cur) };
	if (a === "set") {
		const next = normalizeTodoItems(items);
		return { ok: true, items: next, text: renderTodo(next) };
	}
	if (a === "add") {
		const next = normalizeTodoItems([...cur, ...(Array.isArray(items) ? items : items ? [items] : [])]);
		return { ok: true, items: next, text: renderTodo(next) };
	}
	if (a === "done" || a === "start") {
		const needle = String(text ?? "").replace(/\s+/g, " ").trim().toLowerCase();
		if (!needle) return { ok: false, error: "text is required for done/start" };
		let idx = cur.findIndex((i) => i.text.toLowerCase() === needle);
		if (idx < 0) idx = cur.findIndex((i) => i.text.toLowerCase().includes(needle));
		if (idx < 0) return { ok: false, error: `no todo item matches "${needle.slice(0, 80)}"` };
		const item = cur[idx];
		if (a === "start" && item.status === "done") {
			return { ok: false, error: `item #${idx + 1} is already done: "${item.text}"` };
		}
		// Ordering is strict: do not jump ahead of earlier unfinished items, and keep one current item.
		const earlierOpen = cur.findIndex((i, n) => n < idx && i.status !== "done");
		if (earlierOpen >= 0 && a !== "done") {
			return {
				ok: false,
				error: `order: finish item #${earlierOpen + 1} first ("${cur[earlierOpen].text}")`,
			};
		}
		if (a === "done" && earlierOpen >= 0) {
			return {
				ok: false,
				error: `order: mark earlier item #${earlierOpen + 1} done first ("${cur[earlierOpen].text}")`,
			};
		}
		if (a === "start") {
			const other = cur.findIndex((i, n) => n !== idx && i.status === "in_progress");
			if (other >= 0) {
				return {
					ok: false,
					error: `order: item #${other + 1} is already in progress ("${cur[other].text}"); mark it done first`,
				};
			}
		}
		const next = cur.map((i, n) => (n === idx ? { ...i, status: a === "done" ? "done" : "in_progress" } : i));
		return { ok: true, items: next, text: renderTodo(next) };
	}
	return { ok: false, error: "action must be one of: set, add, done, start, list" };
}

// ---- Child subagent output parsing ----

function blankUsage() {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, costUsd: 0 };
}

function addUsage(total, u) {
	if (!u || typeof u !== "object") return;
	total.input += Number(u.input ?? 0) || 0;
	total.output += Number(u.output ?? 0) || 0;
	total.cacheRead += Number(u.cacheRead ?? 0) || 0;
	total.cacheWrite += Number(u.cacheWrite ?? 0) || 0;
	total.reasoning += Number(u.reasoning ?? 0) || 0;
	total.totalTokens += Number(u.totalTokens ?? u.total ?? 0) || 0;
	const c = typeof u.cost === "number" ? u.cost : Number(u.cost?.total ?? 0);
	if (Number.isFinite(c)) total.costUsd += c;
}

/** Parse `pi --mode json --print` JSONL output into final text + summed usage. */
export function parseChildJsonl(stdout) {
	let finalText = "";
	let provider = "";
	let model = "";
	let turns = 0;
	let error = "";
	let stopReason = "";
	const usage = blankUsage();
	for (const line of String(stdout ?? "").split(/\r?\n/)) {
		const t = line.trim();
		if (!t || t[0] !== "{") continue;
		let ev;
		try {
			ev = JSON.parse(t);
		} catch {
			continue;
		}
		if (ev.type === "message_end" && ev.message && ev.message.role === "assistant") {
			const m = ev.message;
			turns += 1;
			if (m.provider) provider = String(m.provider);
			if (m.model) model = String(m.model);
			if (m.stopReason) stopReason = String(m.stopReason);
			if (m.stopReason === "error" && m.errorMessage && !error) error = String(m.errorMessage).slice(0, 400);
			if (m.usage) addUsage(usage, m.usage);
			const text = (m.content || [])
				.filter((c) => c && c.type === "text" && typeof c.text === "string")
				.map((c) => c.text)
				.join("\n")
				.trim();
			if (text) finalText = text;
		}
	}
	if (!error && !finalText && turns > 0 && stopReason === "error") error = "child agent failed without output";
	return { finalText, usage, provider, model, turns, error };
}

export function sumTaskUsage(rows) {
	const total = blankUsage();
	for (const r of rows || []) addUsage(total, r?.usage);
	return total;
}
