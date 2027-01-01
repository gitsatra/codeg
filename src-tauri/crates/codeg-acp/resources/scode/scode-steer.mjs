// SCode mid-work steering/request ledger helpers.
// Deterministic, zero-token accounting of owner prompts and steered messages so
// requirements added while a run is active are never lost or forgotten.

import { stripOrcaContext } from "./scode-effort.mjs";
import { planModeForPrompt } from "./scode-plan.mjs";

export const NEW_TEST_REQUEST_RE =
	/\b(?:add|write|include|create)\b[^\n]{0,80}\b(?:regression\s+|unit\s+|new\s+)?tests?\b|(?:اضافه|بنویس|ایجاد)\s*کن?[^\n]{0,40}(?:تست|تست\s*رگرسیون)|(?:تست|تست\s*رگرسیون)[^\n]{0,30}(?:اضافه|بنویس|ایجاد)\s*کن?/i;

const MAX_ENTRIES = 30;
const MAX_TEXT = 600;

export function newRequestLedger() {
	return { seq: 0, entries: [], gateAsked: "" };
}

function normalizeText(text) {
	return stripOrcaContext(String(text ?? "")).replace(/\s+/g, " ").trim();
}

function sameRequestText(stored, incoming) {
	if (!stored || !incoming) return false;
	if (stored === incoming) return true;
	if (stored.endsWith("…")) return incoming.startsWith(stored.slice(0, -1));
	// A mid-work steer may be delivered with SCode's appended owner-update note
	// (input transform). Match the original owner text prefix.
	if (incoming.startsWith(stored)) {
		const rest = incoming.slice(stored.length).trimStart();
		if (rest.startsWith("[SCode mid-work owner update")) return true;
	}
	return false;
}

/**
 * Record an owner request (initial prompt or mid-work steer/followUp).
 * Orca context-only blocks are ignored. A repeated identical message arriving
 * within 1.5s (input hook + before_agent_start overlap) is deduped.
 */
export function recordOwnerRequest(ledger, input = {}) {
	const at = Number.isFinite(Number(input.at)) ? Number(input.at) : Date.now();
	const clean = normalizeText(input.text);
	if (!clean) return { entry: null, ignored: true, reason: "empty-or-context-only" };
	const delivery = input.delivery === "steer" || input.delivery === "followUp" ? input.delivery : "prompt";
	const entries = Array.isArray(ledger.entries) ? ledger.entries : [];
	const last = entries[entries.length - 1];
	if (
		last &&
		last.delivery === delivery &&
		Math.abs(Number(last.queuedAt || 0) - at) <= 1500 &&
		sameRequestText(last.text, clean)
	) {
		return { entry: last, duplicate: true };
	}
	const truncated = clean.length > MAX_TEXT ? clean.slice(0, MAX_TEXT) + "…" : clean;
	const entry = {
		id: (Number(ledger.seq) || 0) + 1,
		text: truncated,
		chars: clean.length,
		delivery,
		source: String(input.source || "user").slice(0, 40),
		tier: input.tier || null,
		queuedAt: at,
		deliveredAt: delivery === "prompt" ? at : null,
		answeredAt: null,
		status: delivery === "prompt" ? "delivered" : "queued",
	};
	ledger.seq = entry.id;
	entries.push(entry);
	if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
	ledger.entries = entries;
	return { entry };
}

/** Mark queued steered messages delivered when they enter the transcript. */
export function markRequestsDelivered(ledger, text, at = Date.now()) {
	const clean = normalizeText(text);
	if (!clean) return [];
	const marked = [];
	for (const entry of ledger.entries || []) {
		if (entry.status !== "queued") continue;
		if (!sameRequestText(entry.text, clean)) continue;
		entry.status = "delivered";
		entry.deliveredAt = at;
		marked.push(entry);
		if (!entry.text.endsWith("…")) break;
	}
	return marked;
}

/** Mark delivered mid-work requests answered once the assistant sends a final (non-tool) reply. */
export function markRequestsAnswered(ledger, at = Date.now()) {
	let count = 0;
	for (const entry of ledger.entries || []) {
		if (entry.status !== "delivered") continue;
		if (entry.delivery === "prompt") continue;
		entry.status = "answered";
		entry.answeredAt = at;
		count += 1;
	}
	return count;
}

/** Delivered mid-work requests that still have no final assistant reply after them. */
export function pendingSteerRequests(ledger) {
	return (ledger.entries || []).filter(
		(e) => (e.delivery === "steer" || e.delivery === "followUp") && e.status === "delivered",
	);
}

export function steerGateHash(_ledger, pending = []) {
	return pending.map((e) => e.id).join(",");
}

function planRank(mode) {
	return mode === "full" ? 2 : mode === "mini" ? 1 : 0;
}

/**
 * Merge a mid-work steered requirement into the active task state:
 * new-test obligation, plan mode upgrade (never downgrade), auto-Ultra,
 * and an extended task prompt for risk detection. Keeps prior edits/checks.
 */
export function mergeSteerRequirements(input = {}) {
	const text = normalizeText(input.text);
	const cls = input.classification || null;
	const currentPlan = ["none", "mini", "full"].includes(input.currentPlanMode) ? input.currentPlanMode : "none";
	const planDecision = planModeForPrompt(text, {
		pref: input.planPref || "auto",
		tier: cls?.tier,
		lean: !!input.lean,
	});
	const upgraded = planRank(planDecision.mode) > planRank(currentPlan);
	const hard = cls?.tier === "hard" || cls?.tier === "heavy" || cls?.ultra === true;
	const ultraAvailable = input.ultraAvailable !== false;
	const ultraAuto = !!ultraAvailable && hard && !input.ultraEnabled && !input.ultraSuppressed;
	const previous = String(input.taskPrompt || "");
	return {
		text,
		tier: cls?.tier || null,
		taskPrompt: text ? (previous ? `${previous}\n${text}` : text) : previous,
		ultraAuto,
		ultraEnabled: !!input.ultraEnabled || ultraAuto,
		requiresNewTest: NEW_TEST_REQUEST_RE.test(text),
		planMode: upgraded ? planDecision.mode : currentPlan,
		planUpgrade: upgraded ? planDecision.mode : null,
		planReason: planDecision.reason,
	};
}
