// SCode Plan mode helpers: automatic Mini Plan for medium prompts, full plan for
// complex tasks, detailed ordered checklist validation, and edit/settle gates.
// Pure and unit-testable; the extension wires them to Pi hooks.

import { normalizeTodoItems } from "./scode-ultra.mjs";
import { stripOrcaContext } from "./scode-effort.mjs";

const WORK_VERB_RE =
	/\b(fix|implement|write|edit|create|build|update|change|remove|delete|add|refactor|rewrite|install|configure|migrate|deploy|debug|test|run|execute|format|round|rename|move|split|validate|return|convert|sort|filter|parse|extract)\b|(اصلاح|درست|بنویس|بساز|اضافه|تغییر بده|پاک کن|حذف کن|اجرا کن|تست کن|پیاده|بررسی|بازبینی|اصلاح کن|اضافه کن|حذف کن)/i;

const NO_EDIT_RE =
	/\b(?:do not|don't|without)\s+(?:(?:run|execute)\s+(?:any\s+)?commands?\s+or\s+)?(?:edit|modify|change|write|touch)\b|(?:فایل|کد|فایل‌ها|کدها)?\s*(?:را\s*)?(?:ویرایش|تغییر)\s*نکن|فقط\s*جواب/i;

const QUESTION_START_RE =
	/^\s*(?:\[[^\]]+\]\s*)?(what|which|where|who|when|why|how|is|are|does|do|can|could|would|should|explain|describe|summari[sz]e|translate|list|show|tell me|find|search)\b|^\s*(?:\[[^\]]+\]\s*)?(چیست|چیه|کجا|کدام|چگونه|چطور|چرا|توضیح|خلاصه|ترجمه|لیست|بگو|نشان بده|پیدا کن)\b/i;

const EXPLICIT_PLAN_RE =
	/\b(full plan|detailed plan|plan mode|write a plan|make a plan|give me a plan|draw up a plan|implementation plan|roadmap|step[- ]by[- ]step plan|plan (?:this|it|out|the (?:task|work|project)))\b|(پلن کامل|نقشه راه|پلن دقیق|برنامه کامل|مرحله به مرحله|(?:یه|یک)?\s*پلن\s*(?:بریز|بده|بساز|بنویس)|(?:یه|یک)?\s*برنامه\s*(?:کامل)?\s*(?:بریز|بده|بساز|بنویس))/i;

const HEAVY_RE =
	/\b(architect\w*|redesign|refactor\w*|rewrite|migrat\w*|from scratch|multi[- ]file|across files|end[- ]to[- ]end|major feature|schema change)\b|(معماری|بازطراحی|ریفکتور|بازنویسی|مهاجرت|چند فایل|چندین فایل|از صفر)/i;

const TRIVIAL_RE = /^(hi|hello|hey|thanks|thank you|salam|سلام|درود|ممنون|مرسی|ok|okay|yes|no|خب|باشه)[\s!.،,]*$/i;

const CONTINUATION_RE = /^(continue|go on|keep going|proceed|ok(ay)?|yes|do it|next|same|ادامه|ادامه بده|خب|باشه|بکن|انجام بده|بعدی)[\s!.،,]*$/i;

export function parsePlanCommand(args) {
	const a = String(args ?? "").trim().toLowerCase();
	if (!a || a === "status") return { action: "status" };
	if (["auto", "off", "mini", "full"].includes(a)) return { action: "set", mode: a };
	return { action: "usage" };
}

export function planCommandUsage() {
	return "Usage: /scode-plan [auto|off|mini|full|status]";
}

export function countTaskSignals(prompt) {
	const raw = String(prompt ?? "").trim();
	if (!raw) return 0;
	const enumerated = (raw.match(/(?:^|[\s:؛،])(?:\(\d{1,2}\)|\d{1,2}[.)])(?=\s)/g) || []).length;
	const bulletLines = raw.split(/\r?\n/).filter((line) => /^\s*(?:[-*•]|\d+[.)])\s+\S/.test(line)).length;
	const clauses = raw
		.split(/\r?\n|;|؛|\.\s+|،\s*|\s+and\s+then\s+|\s+then\s+|\s*,\s*and\s+|\s+and\s+/i)
		.map((part) => part.trim())
		.filter((part) => part.length >= 4 && WORK_VERB_RE.test(part));
	return Math.max(enumerated, bulletLines, clauses.length);
}

export function looksLikeQuestionOrReadOnly(raw) {
	if (NO_EDIT_RE.test(raw)) return true;
	if (CONTINUATION_RE.test(raw) || TRIVIAL_RE.test(raw)) return true;
	if (QUESTION_START_RE.test(raw)) {
		// A question that also clearly asks for an edit ("where is X? fix it") stays work.
		const withoutQuestion = raw.replace(QUESTION_START_RE, "");
		if (!/\b(fix|implement|write|create|build|update|change|remove|delete|refactor|rewrite|add|install|configure|migrate|deploy|debug)\b|(اصلاح کن|درست کن|بنویس|بساز|اضافه کن|حذف کن|تغییر بده|پیاده)/i.test(withoutQuestion)) {
			return true;
		}
	}
	return false;
}

/**
 * Decide the plan mode for one user prompt.
 * @param {string} prompt
 * @param {{ pref?: "auto"|"off"|"mini"|"full", tier?: string }} [opts]
 * @returns {{ mode: "none"|"mini"|"full", reason: string, taskSignals: number }}
 */
export function planModeForPrompt(prompt, opts = {}) {
	const pref = ["auto", "off", "mini", "full"].includes(opts.pref) ? opts.pref : "auto";
	const raw = stripOrcaContext(prompt).trim();
	const signals = countTaskSignals(raw);
	if (pref === "off") return { mode: "none", reason: "pref-off", taskSignals: signals };
	if (!raw || looksLikeQuestionOrReadOnly(raw)) {
		return { mode: "none", reason: "question-or-readonly", taskSignals: signals };
	}
	if (pref === "full") return { mode: "full", reason: "pref-full", taskSignals: signals };
	if (pref === "mini") return { mode: "mini", reason: "pref-mini", taskSignals: signals };
	if (EXPLICIT_PLAN_RE.test(raw)) return { mode: "full", reason: "explicit-plan", taskSignals: signals };
	// Owner-pinned low effort: keep scheduling lean (no auto checklist/todo
	// round-trips) while still allowing explicit plan requests above.
	if (opts.lean) return { mode: "none", reason: "lean-low", taskSignals: signals };
	const hasWork = WORK_VERB_RE.test(raw);
	if (!hasWork) return { mode: "none", reason: "no-work-verb", taskSignals: signals };
	if (signals >= 5) return { mode: "full", reason: "many-tasks", taskSignals: signals };
	if (signals >= 3 && (HEAVY_RE.test(raw) || raw.length > 650)) {
		return { mode: "full", reason: "heavy-multi-task", taskSignals: signals };
	}
	if (signals >= 2) {
		// Auto-Mini is for genuinely hard/heavy work. When the caller supplies a
		// task tier and it is only normal/small, skip the checklist workflow so
		// routine edits stay as lean as vanilla Pi (explicit/configured plan
		// modes and hard/heavy tiers still get Mini/Full Plan).
		if (opts.tier === "normal" || opts.tier === "small") {
			return { mode: "none", reason: "auto-plan-normal-skip", taskSignals: signals };
		}
		return { mode: "mini", reason: "medium-tasks", taskSignals: signals };
	}
	return { mode: "none", reason: "single-task", taskSignals: signals };
}

export function planDirective(mode) {
	if (mode === "full") {
		return [
			"SCode Full Plan mode for this task:",
			"- Before any edit/write, call scode_todo with action \"set\" and an ordered checklist of 3-7 items.",
			"- Write every item as \"task — concrete detail or acceptance check\" (em dash separator). Order items so each depends only on earlier ones, and include a final verification item.",
			"- Present a short plan whose numbered steps embed the same checklist items; do not keep a separate stale list.",
			"- Minimize status calls: in the same assistant turn call scode_todo \"set\" FIRST and your first edit immediately after; later call \"set\" once more with finished items marked [x] (never mark future items done).",
			"- Satisfy every prompt requirement literally; when asked to add a test, add a new test function/case (not only an assertion in an existing test). Keep updates short and report checklist status plus check results.",
		].join("\n");
	}
	return [
		"SCode Mini Plan mode for this task:",
		"- In the same assistant turn call scode_todo action \"set\" FIRST (ordered checklist of 2-4 items) and your first edit/write immediately after; later call \"set\" once with finished items marked [x].",
		"- Write every item as \"task — concrete detail or acceptance check\" (em dash separator). Order items by dependency.",
		"- Minimize status calls: after verification call scode_todo \"set\" once with finished items marked [x]; never mark future items done.",
		"- Satisfy every prompt requirement literally; when asked to add a test, add a new test function/case (not only an assertion in an existing test). Keep the plan compact and report checklist status.",
	].join("\n");
}

/**
 * Validate that the todo list is a usable detailed ordered plan.
 * @returns {{ ok: boolean, errors: string[], items: Array<{text:string,detail?:string,status:string}> }}
 */
export function validatePlanItems(items, { mode = "mini" } = {}) {
	const list = normalizeTodoItems(items);
	const errors = [];
	const min = mode === "full" ? 3 : 2;
	const max = mode === "full" ? 12 : 6;
	if (list.length < min) errors.push(`needs at least ${min} ordered items (got ${list.length})`);
	if (list.length > max) errors.push(`keep the checklist to at most ${max} items (got ${list.length})`);
	for (let i = 0; i < list.length; i++) {
		const item = list[i];
		if (!item.detail || String(item.detail).trim().length < 6) {
			errors.push(`item ${i + 1} needs a concrete detail/acceptance check after " — "`);
		}
		if (String(item.text).length < 3) errors.push(`item ${i + 1} task text is too short`);
	}
	if (mode === "full") {
		const hasVerify = list.some((item) =>
			/(test|check|verify|verify|test|run|validate|lint|build|unittest|pytest|تست|بررسی|تأیید|تایید)/i.test(`${item.text} ${item.detail ?? ""}`),
		);
		if (!hasVerify) errors.push("full plan needs a verification/test item");
	}
	return { ok: errors.length === 0, errors, items: list };
}

/** Pre-edit gate: a planned task may not edit/write until a detailed valid plan exists. */
export function preEditPlanGate({ mode = "none", items = [], touched = false } = {}) {
	if (!mode || mode === "none") return null;
	const directive = planDirective(mode);
	if (!touched) {
		return {
			block: true,
			kind: "plan-missing",
			reason:
				`SCode ${mode === "full" ? "Full" : "Mini"} Plan gate: before editing, write the detailed ordered checklist with ` +
				`scode_todo action "set" (each item "task — detail/acceptance", separated by " — ").\n${directive}`,
		};
	}
	const v = validatePlanItems(items, { mode });
	if (!v.ok) {
		return {
			block: true,
			kind: "plan-format",
			reason:
				`SCode ${mode === "full" ? "Full" : "Mini"} Plan gate: checklist is not a valid plan yet (${v.errors.slice(0, 4).join("; ")}). ` +
				`Fix it with scode_todo (action "set"/"add") before editing.`,
		};
	}
	return null;
}

/** Settle gate: after edits, remind once to finish/check off remaining checklist items. */
export function planSettleDecision({ mode = "none", items = [], edits = 0, askedKinds = [] } = {}) {
	if (!mode || mode === "none" || Number(edits) <= 0) return null;
	const asked = new Set(Array.isArray(askedKinds) ? askedKinds : []);
	const list = normalizeTodoItems(items);
	const v = validatePlanItems(list, { mode });
	if (!v.ok) {
		if (asked.has("plan-format")) return null;
		return {
			kind: "plan-format",
			message:
				`SCode plan gate: after your edits the checklist is not a valid ${mode} plan (${v.errors.slice(0, 3).join("; ")}). ` +
				`Set a detailed ordered checklist with scode_todo, finish remaining work, and report honestly.`,
		};
	}
	const open = list.filter((item) => item.status !== "done");
	if (open.length === 0) return null;
	if (asked.has("plan-items")) return null;
	const next = open[0];
	return {
		kind: "plan-items",
		message:
			`SCode plan gate: ${open.length} checklist item(s) are not marked done; next is "${next.text}". ` +
			`Finish the remaining verification, then mark finished items done in one scode_todo set call with [x] prefixes and give the final report. ` +
			`If an item is blocked or unnecessary, say so explicitly and update the checklist.`,
	};
}

/** Compact status for /scode-plan and /scode-status. */
export function renderPlanProgress(items) {
	const list = normalizeTodoItems(items);
	const done = list.filter((item) => item.status === "done").length;
	const next = list.find((item) => item.status !== "done");
	if (!list.length) return "plan empty (0/0)";
	return `${done}/${list.length} done${next ? `; next: #${list.indexOf(next) + 1} ${next.status === "in_progress" ? "in progress — " : ""}${next.text}` : "; all done"}`;
}
