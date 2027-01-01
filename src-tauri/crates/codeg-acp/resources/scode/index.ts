/**
 * SCode core extension for Pi.
 *
 * Efficiency + quality layer for the SCode harness:
 *  - stable, tiny appended rules (prompt-cache friendly; never mutated per prompt)
 *  - adaptive "AI middle" effort: easy prompts -> low, hard -> high, max only if
 *    the owner explicitly selects/holds it; changing effort never changes prefix
 *  - per-directory project map tool (scode_map) with content-hash cache (v3)
 *  - narrow reads, test-output digest, capped tool output (full output spilled)
 *  - repeated read-only result dedupe, stuck-loop guard, repeated-failure storm breaker
 *  - no turn cap (unlimited turns like other harnesses)
 *  - cache-safe compaction: summarize using the existing cached prefix
 *  - soft cost budget guard; cache warming disabled
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync } from "node:fs";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { buildIndex, lookup } from "./scode-index.mjs";
import { classifyPrompt, decideAutoUltra, parseEffortCommand, selectScodeTools, stripOrcaContext } from "./scode-effort.mjs";
import { hashText, redactSecrets, usageSummary, writeTelemetry } from "./scode-telemetry.mjs";
import { digestTestOutput, isTestCommand, stripAnsi } from "./scode-shape.mjs";
import { buildMemorySnapshot, listMemory, runMemoryAction, MEMORY_SCOPES } from "./scode-memory.mjs";
import {
	applyTodoAction,
	gateDecision,
	hasSelfReviewMarker,
	isRiskyTask,
	isVerifyCommand,
	normalizeTodoItems,
	parseChildJsonl,
	parseUltraCommand,
	renderTodo,
	ultraCommandUsage,
} from "./scode-ultra.mjs";
import { truthGateDecision } from "./scode-verification.mjs";
import { compactSystemPrompt } from "./scode-prompt.mjs";
import { createLoopTracker, detectRepeatIntent, isDestructiveBash } from "./scode-loop.mjs";
import {
	NEW_TEST_REQUEST_RE,
	newRequestLedger,
	recordOwnerRequest,
	markRequestsDelivered,
	markRequestsAnswered,
	pendingSteerRequests,
	steerGateHash,
	mergeSteerRequirements,
} from "./scode-steer.mjs";
import {
	classifyWorkerTier,
	validateWorkerBriefInput,
	buildWorkerBrief,
	buildWorkerStartArgs,
	buildWorkerSendArgs,
	buildWorkerListArgs,
	buildWorkerShowArgs,
	buildWorkerReadArgs,
	resolveOrcaCli,
	detectOrcaEnvironment,
	formatWorkerStart,
	formatWorkerSend,
	formatWorkerList,
	formatWorkerShow,
	formatWorkerRead,
} from "./scode-orca.mjs";
import {
	parsePlanCommand,
	planCommandUsage,
	planDirective,
	looksLikeQuestionOrReadOnly,
	planModeForPrompt,
	planSettleDecision,
	preEditPlanGate,
	renderPlanProgress,
	validatePlanItems,
} from "./scode-plan.mjs";

// Legacy profile exists only for controlled before/after benchmarks.
const LEGACY = process.env.SCODE_PROFILE === "legacy";
const MAX_READ_LINES = Number(process.env.SCODE_MAX_READ_LINES || (LEGACY ? 300 : 400));
const MAX_TEXT_CHARS = Number(process.env.SCODE_MAX_TOOL_CHARS || (LEGACY ? 16000 : 8000));
const MAX_USD = Number(process.env.SCODE_MAX_USD || 5);
const STORM_LIMIT = Number(process.env.SCODE_STORM_LIMIT || 3);
const LOOP_LIMIT = Number(process.env.SCODE_LOOP_LIMIT || 4);
const MAX_GREP = Number(process.env.SCODE_MAX_GREP || 60);
const BASH_TIMEOUT_SEC = Number(process.env.SCODE_BASH_TIMEOUT_SEC || 120);
// Orca's structured session has an explicit manual effort selector; do not let SCode's
// adaptive classifier override the level the owner picked there.
const ORCA_MANUAL_EFFORT = process.env.ORCA_STRUCTURED_SESSION === "1";
const ADAPTIVE_EFFORT = !ORCA_MANUAL_EFFORT && !LEGACY && process.env.SCODE_ADAPTIVE_EFFORT !== "0";
// Provider caches are partitioned by reasoning_effort (verified on DeepSeek Flash):
// changing effort mid-session loses the cached prefix. Cache-aware mode still starts
// easy sessions at low and escalates low->high for hard prompts, but never downgrades
// high->low after a request in this session just to save a few reasoning tokens.
const CACHE_AWARE_EFFORT = !LEGACY && process.env.SCODE_CACHE_AWARE_EFFORT !== "0";
const TEST_DIGEST = !LEGACY && process.env.SCODE_TEST_DIGEST !== "0";
const CACHE_SAFE_COMPACT = !LEGACY && process.env.SCODE_CACHE_SAFE_COMPACT !== "0";

// Phase 3 (phase-2-compatible flags allow clean A/B benchmarks):
// memory = Hermes-style bounded persistent memory; todo = plan checklist;
// agent = fresh-context subagents (scout/plan/review); ultra = verification/review gate.
const IS_CHILD = process.env.SCODE_CHILD === "1";
const MEMORY_ENABLED = !LEGACY && !IS_CHILD && process.env.SCODE_MEMORY !== "0";
const TODO_ENABLED = !LEGACY && process.env.SCODE_TODO !== "0";
const AGENT_ENABLED = !LEGACY && !IS_CHILD && process.env.SCODE_AGENT !== "0";
const ULTRA_AVAILABLE = !LEGACY && !IS_CHILD && process.env.SCODE_ULTRA !== "disable";
const TRUTH_ENABLED = !LEGACY && !IS_CHILD && process.env.SCODE_TRUTH !== "0";
const COMPACT_PROMPT = !LEGACY && process.env.SCODE_COMPACT_PROMPT !== "0";
// Plan mode: automatic Mini Plan for medium prompts (2-4 tasks), Full Plan for
// complex/multi-file work; detailed ordered checklist in scode_todo, checked off as
// work proceeds. Legacy/child runs keep it off for clean A/B benchmarks.
const PLAN_ENABLED = !LEGACY && !IS_CHILD && process.env.SCODE_PLAN !== "0";
const ORCA_ENV = detectOrcaEnvironment(process.env);
// Worker coordinator tool: bot/foreman chats only (never workers or plain terminals).
const ORCA_ENABLED = !LEGACY && !IS_CHILD && process.env.SCODE_ORCA !== "0" && ORCA_ENV.botChat;
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");

const DEBUG_LOG = process.env.SCODE_DEBUG_LOG || "";
function debugLog(msg: string, data?: unknown) {
	if (!DEBUG_LOG) return;
	try {
		appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${msg}${data === undefined ? "" : " " + JSON.stringify(data)}\n`);
	} catch { /* ignore */ }
}

function buildScodeRules(): string {
	// Keep this block compact: tool usage guidance lives in each tool's
	// promptGuidelines and is only sent while that tool is active. The fixed
	// prompt cost matters more than prose because it is paid on every request.
	const lines = [
		"",
		"## SCode rules",
		"- Batch independent tool calls; locate with rg/read only hit files/lines; never re-read unchanged files or repeat a failing call.",
		"- Satisfy every requirement literally; when asked to add a test, add a new test function/case.",
		"- After edits run the smallest relevant check; never claim tests/checks passed or verified unless that check ran after your last edit and exited 0; otherwise say UNVERIFIED or FAILED with the real output.",
	];
	if (LEGACY) {
		lines.push("- Use scode_map first to locate files/symbols; read only the lines you need (symbols include name@line).");
	}
	return lines.join("\n");
}

const SCODE_RULES = buildScodeRules();

const ULTRA_RULES = `

## SCode Ultra mode
- Locate with targeted rg/read; batch independent calls; never re-read unchanged files or repeat a failing call.
- Satisfy every requirement literally; when asked to add a test, add a new test function/case.
- After the last edit run the smallest relevant check; never claim tests/checks passed or verified unless it ran after the last edit and exited 0; report failures honestly as FAILED.
- Before finishing, re-check the task against edits and checks already in context; fix real gaps and re-run affected checks only; do not repeat passing checks.
- Finish concisely (changed files, check results) and end with "self-review: ok" once done.`;

type SimpleLevel = "low" | "high";
type TaskTier = "small" | "normal" | "hard" | "heavy";

interface EffortState {
	adaptive: boolean;
	maxLocked: boolean;
	pinned: SimpleLevel | null;
	lastLevel: SimpleLevel | null;
	lastTier: TaskTier | null;
	lastDecision: { level: string; reason: string };
	autoApply: { level: string; from: string } | null;
	hasPriorRequest: boolean;
	lastAppliedLevel: string;
}

interface Metrics {
	costUsd: number;
	turns: number;
	requestTurns: number;
	requestStartCostUsd: number;
	requests: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	reasoningTokens: number;
	failures: Map<string, number>;
	loops: ReturnType<typeof createLoopTracker>;
	resultHashes: Map<string, string>;
	outputCounter: number;
	dedupeHits: number;
	digests: number;
	charsSaved: number;
	compactionCalls: number;
	compactionCacheRead: number;
	subagentRuns: number;
	subagentCostUsd: number;
	memoryOps: number;
	gateContinuations: number;
}

function newMetrics(): Metrics {
	return {
		costUsd: 0,
		turns: 0,
		requestTurns: 0,
		requestStartCostUsd: 0,
		requests: 0,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		reasoningTokens: 0,
		failures: new Map(),
		loops: createLoopTracker(LOOP_LIMIT),
		resultHashes: new Map(),
		outputCounter: 0,
		dedupeHits: 0,
		digests: 0,
		charsSaved: 0,
		compactionCalls: 0,
		compactionCacheRead: 0,
		subagentRuns: 0,
		subagentCostUsd: 0,
		memoryOps: 0,
		gateContinuations: 0,
	};
}

interface UltraState {
	enabled: boolean;
	autoSuppressed: boolean;
	reviewMode: "auto" | "required" | "off";
	taskPrompt: string;
	active: boolean;
	edits: number;
	changedFiles: Set<string>;
	checkValid: boolean;
	checkPassed: boolean;
	reviewValid: boolean;
	attempts: number;
	askedKinds: string[];
}

function newUltraState(): UltraState {
	const rm = String(process.env.SCODE_ULTRA_REVIEW || "auto").toLowerCase();
	return {
		enabled: false,
		autoSuppressed: false,
		reviewMode: rm === "off" || rm === "required" ? (rm as "off" | "required") : "auto",
		taskPrompt: "",
		active: false,
		edits: 0,
		changedFiles: new Set(),
		checkValid: false,
		checkPassed: false,
		reviewValid: false,
		attempts: 0,
		askedKinds: [],
	};
}

interface TruthState {
	seq: number;
	edits: number;
	lastEditSeq: number;
	checkValid: boolean;
	lastCheckSeq: number;
	checkPassed: boolean;
	lastCheckCommand: string;
	lastCheckOutput: string;
	attempts: number;
	askedKinds: string[];
	requiresNewTest: boolean;
	newTestAdded: boolean;
}

function newTruthState(): TruthState {
	return {
		seq: 0,
		edits: 0,
		lastEditSeq: 0,
		checkValid: false,
		lastCheckSeq: 0,
		checkPassed: false,
		lastCheckCommand: "",
		lastCheckOutput: "",
		attempts: 0,
		askedKinds: [],
		requiresNewTest: false,
		newTestAdded: false,
	};
}

function addedNewTestFunction(toolName: string, input: any): boolean {
	const p = String(input?.path ?? "");
	const isTestFile =
		/(^|\/)(?:tests?|__tests__)\//.test(p) ||
		/(^|\/)test_[^/]+$/.test(p) ||
		/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(p);
	if (!isTestFile) return false;
	let added = "";
	if (toolName === "write") added = String(input?.content ?? "");
	else if (Array.isArray(input?.edits)) added = input.edits.map((e: any) => String(e?.newText ?? "")).join("\n");
	else added = String(input?.newText ?? "");
	return (
		/(^|\n)\s*(?:async\s+)?def\s+test_\w+\s*\(/.test(added) ||
		/(^|\n)\s*(?:it|test)\s*\(\s*['"`]/.test(added) ||
		/(^|\n)\s*func\s+Test\w+\s*\(/.test(added)
	);
}

interface SessionExtras {
	memoryText: string | undefined;
	memoryEntries: number;
	promptFrozen: boolean;
	ultraInPrompt: boolean;
}

type PlanMode = "none" | "mini" | "full";
type PlanPref = "auto" | "off" | "mini" | "full";

interface PlanState {
	pref: PlanPref;
	mode: PlanMode;
	reason: string;
	touched: boolean;
	edits: number;
	askedKinds: string[];
	continuations: number;
}

function initialPlanPref(): PlanPref {
	const env = String(process.env.SCODE_PLAN_MODE || "").toLowerCase();
	return env === "auto" || env === "off" || env === "mini" || env === "full" ? env : "auto";
}

function newPlanState(): PlanState {
	return {
		pref: initialPlanPref(),
		mode: "none",
		reason: "idle",
		touched: false,
		edits: 0,
		askedKinds: [],
		continuations: 0,
	};
}

const AGENT_MODES: Record<string, { tools: string; thinking: string; maxUsd: number; timeoutMs: number; instructions: string }> = {
	scout: {
		tools: "read,grep,find,ls,scode_map",
		thinking: "low",
		maxUsd: 0.12,
		timeoutMs: 90_000,
		instructions:
			"You are a read-only SCode scout with a fresh context. Locate only what the task needs: use scode_map (content/query/dir) first, then narrow reads (offset/limit) or targeted grep. Never scan the whole repo for one symbol. Do not edit files. Return the smallest useful set of facts with exact file:line references, key signatures, and constraints. If the answer is not found, say what you checked.",
	},
	plan: {
		tools: "read,grep,find,ls,scode_map",
		thinking: "high",
		maxUsd: 0.18,
		timeoutMs: 120_000,
		instructions:
			"You are a read-only SCode planner with a fresh context. Inspect only the files needed (scode_map first, narrow reads). Produce a concise implementation plan: numbered steps, exact files/symbols to change, verification commands to run, and main risks/edge cases. Do not edit files.",
	},
	review: {
		tools: "read,grep,find,ls,scode_map,bash",
		thinking: "high",
		maxUsd: 0.25,
		timeoutMs: 200_000,
		instructions:
			"You are an independent SCode reviewer with a fresh context. Inspect the original task, changed files/diff, and check results using narrow reads, scode_map, or read-only bash (e.g. git diff). Do not modify files. Report only real, actionable findings against the task/acceptance criteria, each with severity and file:line; avoid style nits. If no real issue exists, reply APPROVED followed by one line on what you checked.",
	},
};

function runChildPi({ piBin, args, cwd, env, timeoutMs, signal, maxBytes = 4 * 1024 * 1024 }: {
	piBin: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	timeoutMs: number;
	signal?: AbortSignal;
	maxBytes?: number;
}): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean; aborted: boolean; overflow: boolean; spawnError?: string }> {
	return new Promise((resolve) => {
		let child: any;
		try {
			child = spawn(piBin, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
		} catch (error: any) {
			resolve({ code: null, stdout: "", stderr: "", timedOut: false, aborted: false, overflow: false, spawnError: String(error?.message || error) });
			return;
		}
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let aborted = false;
		let overflow = false;
		let settled = false;
		const kill = () => {
			try { child.kill("SIGTERM"); } catch { /* ignore */ }
			setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } }, 1500).unref?.();
		};
		const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
		const onAbort = () => { aborted = true; kill(); };
		if (signal) {
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
		}
		const finish = (res: any) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			try { signal?.removeEventListener("abort", onAbort); } catch { /* ignore */ }
			resolve(res);
		};
		child.stdout?.on("data", (d: Buffer) => {
			if (stdout.length + d.length > maxBytes) {
				overflow = true;
				stdout += d.toString("utf8").slice(0, Math.max(0, maxBytes - stdout.length));
				kill();
				return;
			}
			stdout += d.toString("utf8");
		});
		child.stderr?.on("data", (d: Buffer) => {
			if (stderr.length < 4000) stderr += d.toString("utf8").slice(0, 4000 - stderr.length);
		});
		child.on("error", (error: any) => {
			finish({ code: null, stdout, stderr, timedOut, aborted, overflow, spawnError: String(error?.message || error) });
		});
		child.on("close", (code: number | null) => {
			finish({ code, stdout, stderr, timedOut, aborted, overflow });
		});
	});
}

function resolvePiBin(): string {
	const explicit = process.env.SCODE_PI_BIN;
	if (explicit) return explicit;
	const local = path.join(os.homedir(), ".local", "bin", "pi");
	if (existsSync(local)) return local;
	return "pi";
}

function newEffortState(): EffortState {
	return {
		adaptive: ADAPTIVE_EFFORT,
		maxLocked: false,
		pinned: null,
		lastLevel: null,
		lastTier: null,
		lastDecision: { level: "high", reason: "startup" },
		autoApply: null,
		hasPriorRequest: false,
		lastAppliedLevel: "high",
	};
}

function textOf(content: any[]): string {
	return (content || [])
		.filter((c) => c && c.type === "text" && typeof c.text === "string")
		.map((c) => c.text)
		.join("\n");
}

function canonicalInput(toolName: string, input: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = { ...(input || {}) };
	if (toolName === "read") {
		const limit = Number(out.limit);
		if (!Number.isFinite(limit) || limit <= 0 || limit > MAX_READ_LINES) out.limit = MAX_READ_LINES;
	} else if (toolName === "bash") {
		const timeout = Number(out.timeout);
		if (!Number.isFinite(timeout) || timeout <= 0) out.timeout = BASH_TIMEOUT_SEC;
	} else if (toolName === "grep") {
		const limit = Number(out.limit);
		if (!Number.isFinite(limit) || limit <= 0 || limit > MAX_GREP) out.limit = MAX_GREP;
	}
	return out;
}

function callKey(toolName: string, input: Record<string, unknown>): string {
	const canonical = canonicalInput(toolName, input);
	const ordered: Record<string, unknown> = {};
	for (const k of Object.keys(canonical).sort()) ordered[k] = canonical[k];
	return `${toolName}:${JSON.stringify(ordered)}`;
}

function errorHint(toolName: string, text: string): string {
	const t = text.toLowerCase();
	if (/\b(429|rate limit|too many requests|overloaded)\b/.test(t)) {
		return "Hint: upstream rate limit/overload; wait or use a different approach instead of immediate retries.";
	}
	if (/\b(econnrefused|econnreset|enotfound|etimedout|network error)\b/.test(t)) {
		return "Hint: network/provider failure; check connectivity or retry once later, do not loop.";
	}
	if (toolName === "read" || toolName === "edit" || toolName === "write") {
		if (/\b(enoent|no such file|does not exist|not found)\b/.test(t) && !/not found in (the )?file/.test(t)) {
			return "Hint: path missing. Use scode_map, glob, or ls to find the real path before retrying.";
		}
		if (/\b(eisdir|is a directory)\b/.test(t)) {
			return "Hint: this is a directory; list it or pick a file inside it.";
		}
		if (/\b(eacces|permission denied)\b/.test(t)) {
			return "Hint: permission denied. Check path ownership/permissions; do not retry unchanged.";
		}
		if (toolName === "edit" && /(not found in file|could not find|oldtext|no match|multiple matches)/.test(t)) {
			return "Hint: edit target did not match uniquely. Re-read the current lines and use a smaller exact oldText.";
		}
	}
	if (toolName === "bash") {
		if (/\b(timed out|timeout)\b/.test(t)) {
			return "Hint: command timed out. Narrow its scope, add a smaller timeout, or run a targeted check instead.";
		}
		if (/\bcommand exited with code\b/.test(t) || /\bexit code [1-9]\d*\b/.test(t)) {
			return "Hint: non-zero exit. Read stderr above and fix the cause; do not rerun the identical command.";
		}
	}
	if (toolName === "scode_map" && /\b(failed|error)\b/.test(t)) {
		return "Hint: map/index failed; use a direct ls/read fallback or run /scode-index.";
	}
	return "";
}

function headTail(text: string, maxChars: number) {
	const tailLen = Math.min(3000, Math.max(400, Math.floor(maxChars * 0.35)));
	const headLen = Math.max(600, maxChars - tailLen - 300);
	if (text.length <= headLen + tailLen) {
		return { head: text, tail: "", omitted: 0, changed: false };
	}
	const head = text.slice(0, headLen);
	const tail = text.slice(-tailLen);
	return { head, tail, omitted: text.length - headLen - tailLen, changed: true };
}

export default function scodeCore(pi: ExtensionAPI) {
	let metrics = newMetrics();
	let effort = newEffortState();
	let ultra = newUltraState();
	let truth = newTruthState();
	let todoItems: Array<{ text: string; status: string; detail?: string }> = [];
	let planState: PlanState = newPlanState();
	let extras: SessionExtras = { memoryText: undefined, memoryEntries: 0, promptFrozen: false, ultraInPrompt: false };
	let repeatIntent = false;
	let requests = newRequestLedger();
	const toolStarts = new Map<string, number>();

	const persistRequests = () => {
		try {
			pi.appendEntry("scode-requests", {
				seq: requests.seq,
				entries: requests.entries.slice(-30),
				gateAsked: requests.gateAsked,
			});
		} catch { /* ignore */ }
	};
	const isFinalAssistantMessage = (msg: any): boolean => {
		if (!msg || msg.role !== "assistant") return false;
		if (msg.stopReason === "toolUse") return false;
		const c = msg.content;
		if (Array.isArray(c) && c.some((b: any) => b && b.type === "toolCall")) return false;
		return true;
	};
	const runOrcaCommand = async (args: string[], ctx: any, signal?: AbortSignal) => {
		const cwd = ctx?.cwd && existsSync(String(ctx.cwd)) ? String(ctx.cwd) : os.homedir();
		return await runChildPi({
			piBin: resolveOrcaCli(),
			args,
			cwd,
			env: process.env,
			timeoutMs: 30_000,
			signal,
			maxBytes: 2 * 1024 * 1024,
		});
	};
	const orcaRunFailure = (run: any): string => {
		if (run.spawnError) return `spawn failed: ${run.spawnError}`;
		if (run.aborted) return "aborted";
		if (run.timedOut) return "timed out after 30s";
		if (run.overflow) return "output exceeded buffer limit";
		if (run.code !== 0 && !String(run.stdout || "").trim()) {
			return `orca exited with code ${run.code}${run.stderr ? `: ${String(run.stderr).slice(0, 400)}` : ""}`;
		}
		return "";
	};
	const resolveSpecDir = async (ctx: any): Promise<string> => {
		const cwd = String(ctx?.cwd || "");
		if (cwd && cwd !== "/" && existsSync(path.join(cwd, ".agent"))) {
			const dir = path.join(cwd, ".agent", "specs");
			await fs.mkdir(dir, { recursive: true });
			return dir;
		}
		const dir = path.join(os.tmpdir(), "scode-worker-specs");
		await fs.mkdir(dir, { recursive: true, mode: 0o700 });
		return dir;
	};
	const slugify = (text: string): string =>
		String(text || "worker")
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 44) || "worker";
	try {
		pi.registerFlag("ultra", {
			description: "Start with SCode Ultra mode (verification + independent review gates)",
			type: "boolean",
			default: false,
		});
		pi.registerFlag("plan", {
			description: "SCode plan mode preference: auto | off | mini | full",
			type: "string",
			default: "",
		});
	} catch { /* flag may already exist on reload */ }
	debugLog("factory", { adaptive: effort.adaptive });

	const currentModelLabel = (ctx: any): string => {
		const provider = ctx?.model?.provider ?? "";
		const id = ctx?.model?.id ?? "";
		return provider && id ? `${provider}/${id}` : "model";
	};

	const sessionMeta = (ctx: any) => {
		let sessionId = "";
		let sessionFile = "";
		try { sessionId = String(ctx?.sessionManager?.getSessionId?.() ?? ""); } catch { /* ignore */ }
		try { sessionFile = String(ctx?.sessionManager?.getSessionFile?.() ?? ""); } catch { /* ignore */ }
		return {
			...(sessionId ? { sessionId } : {}),
			...(sessionFile ? { sessionFile } : {}),
			...(ctx?.cwd ? { cwd: String(ctx.cwd) } : {}),
		};
	};
	const emit = (event: string, data: Record<string, unknown> = {}, ctx?: any) => {
		try {
			writeTelemetry({ event, ...(ctx ? sessionMeta(ctx) : {}), ...data });
		} catch { /* ignore */ }
	};

	const refreshStatus = (ctx: any) => {
		try {
			const cur = String(pi.getThinkingLevel?.() ?? "off");
			const mode = !effort.adaptive
				? "fixed"
				: effort.maxLocked
					? "max"
					: effort.pinned
						? `pinned`
						: "auto";
			const label = mode === "auto" ? `auto(${cur})` : mode === "max" ? `max(${cur})` : `${mode}(${cur})`;
			ctx?.ui?.setStatus?.("scode", `SCode · ${currentModelLabel(ctx)} · effort ${label}`);
		} catch { /* UI may be unavailable in headless modes */ }
	};

	const applyEffort = (level: string, ctx: any) => {
		try {
			const from = String(pi.getThinkingLevel?.() ?? "off");
			if (from !== level) {
				effort.autoApply = { level, from };
				try {
					pi.setThinkingLevel(level as any);
				} finally {
					// If the model clamped/rejected the level no select event may fire; never leave a stale marker.
					if (String(pi.getThinkingLevel?.() ?? "off") !== level) effort.autoApply = null;
				}
			}
		} catch { /* invalid/unsupported level: keep previous */ }
		effort.lastAppliedLevel = String(pi.getThinkingLevel?.() ?? effort.lastAppliedLevel);
		refreshStatus(ctx);
	};

	pi.on("session_start", async (_event, ctx) => {
		metrics = newMetrics();
		effort = newEffortState();
		ultra = newUltraState();
		truth = newTruthState();
		planState = newPlanState();
		todoItems = [];
		extras = { memoryText: undefined, memoryEntries: 0, promptFrozen: false, ultraInPrompt: false };
		requests = newRequestLedger();
		toolStarts.clear();
		try {
			const current = String(pi.getThinkingLevel?.() ?? "off");
			// A max level present at start means the owner launched/resumed with max.
			effort.maxLocked = current === "max";
			effort.lastLevel = current === "low" ? "low" : "high";
			effort.lastAppliedLevel = current;
			effort.lastDecision = effort.maxLocked
				? { level: "max", reason: "owner-started-max" }
				: { level: effort.lastLevel, reason: "startup" };
			// Explicit startup pin for A/B benchmarks and deterministic harness runs:
			// SCODE_EFFORT=low|high|max keeps adaptive classification from changing it.
			const envEffort = String(process.env.SCODE_EFFORT || "").trim().toLowerCase();
			if (envEffort === "low" || envEffort === "high") {
				effort.pinned = envEffort;
				effort.maxLocked = false;
				effort.lastDecision = { level: envEffort, reason: "env-pinned" };
			} else if (envEffort === "max") {
				effort.maxLocked = true;
				effort.pinned = null;
				effort.lastDecision = { level: "max", reason: "env-max" };
			}
			// Resumed sessions already have a provider cache prefix; new sessions do not.
			try {
				const branch: any[] = (ctx.sessionManager as any)?.getBranch?.() ?? [];
				effort.hasPriorRequest = branch.some(
					(e) => e?.type === "message" && (e?.message?.role === "user" || e?.message?.role === "assistant"),
				);
			} catch {
				effort.hasPriorRequest = false;
			}
			// Restore phase-3 session state (ultra on/off + injected prompt form, todo list).
			let savedUltra: any = null;
			let savedTodo: any = null;
			let savedPlan: any = null;
			let savedRequests: any = null;
			try {
				const entries: any[] = (ctx.sessionManager as any)?.getEntries?.() ?? (ctx.sessionManager as any)?.getBranch?.() ?? [];
				for (const e of entries) {
					if (e?.type === "custom" && e.customType === "scode-state" && e.data) savedUltra = e.data;
					if (e?.type === "custom" && e.customType === "scode-todo" && e.data) savedTodo = e.data;
					if (e?.type === "custom" && e.customType === "scode-plan-pref" && e.data) savedPlan = e.data;
					if (e?.type === "custom" && e.customType === "scode-requests" && e.data) savedRequests = e.data;
				}
			} catch { /* ignore */ }
			if (savedRequests && Array.isArray(savedRequests.entries)) {
				requests.seq = Number(savedRequests.seq) || 0;
				requests.entries = savedRequests.entries.slice(-30);
				requests.gateAsked = String(savedRequests.gateAsked || "");
			}
			if (PLAN_ENABLED) {
				let flagPlan = "";
				try { flagPlan = String(pi.getFlag?.("plan") ?? "").toLowerCase(); } catch { /* ignore */ }
				const restored = ["auto", "off", "mini", "full"].includes(savedPlan?.pref) ? savedPlan.pref : "";
				const fromFlag = ["auto", "off", "mini", "full"].includes(flagPlan) ? flagPlan : "";
				planState.pref = (fromFlag || restored || initialPlanPref()) as PlanPref;
			}
			if (TODO_ENABLED && savedTodo && Array.isArray(savedTodo.items)) {
				todoItems = normalizeTodoItems(savedTodo.items);
			}
			// `/scode-ultra off` suppresses auto-Ultra for the live session only:
			// Orca's startup launch-option sync also sends `/scode-ultra off`, which
			// must not permanently disable tier-based auto-Ultra on later resumes.
			ultra.autoSuppressed = false;
			let flagOn = false;
			try { flagOn = !!pi.getFlag?.("ultra"); } catch { /* ignore */ }
			const envFlag = process.env.SCODE_ULTRA;
			const envOn = envFlag === "1" || envFlag === "on" || envFlag === "true";
			const startOn = ULTRA_AVAILABLE && (envOn || flagOn);
			if (effort.hasPriorRequest) {
				extras.promptFrozen = true;
				extras.ultraInPrompt = !!savedUltra?.ultraInPrompt;
				ultra.enabled = ULTRA_AVAILABLE && (startOn || !!savedUltra?.ultra);
				if (ultra.enabled && !extras.ultraInPrompt) {
					try {
						await pi.sendMessage(
							{ customType: "scode-ultra", content: ULTRA_RULES, display: false },
							{ deliverAs: "nextTurn", triggerTurn: false },
						);
					} catch { /* ignore */ }
				}
			} else {
				extras.promptFrozen = false;
				ultra.enabled = startOn;
				extras.ultraInPrompt = startOn;
			}
		} catch { /* ignore */ }
		refreshStatus(ctx);
		emit("session_start", {
			resumed: effort.hasPriorRequest,
			model: currentModelLabel(ctx),
			thinkingLevel: String(pi.getThinkingLevel?.() ?? "off"),
			adaptive: effort.adaptive,
			orcaManual: ORCA_MANUAL_EFFORT,
			ultra: ultra.enabled,
			ultraInPrompt: extras.ultraInPrompt,
			planPref: planState.pref,
		}, ctx);
	});

	pi.on("thinking_level_select", async (event, ctx) => {
		const ev: any = event;
		debugLog("thinking_level_select", { event: ev, own: !!effort.autoApply });
		const level = String(ev?.level ?? "");
		const prev = String(ev?.previousLevel ?? "");
		if (effort.autoApply) {
			const applied = effort.autoApply;
			effort.autoApply = null;
			if (level === applied.level || prev === applied.from) {
				if (level === "max") effort.maxLocked = true;
				effort.lastAppliedLevel = level;
				refreshStatus(ctx);
				return;
			}
		}
		// External change (shortcut, RPC, CLI flag, or model switch): respect it.
		if (level === "max") {
			effort.maxLocked = true;
			effort.pinned = null;
			effort.lastDecision = { level: "max", reason: "owner-selected-max" };
		} else if (level === "low" || level === "high") {
			effort.maxLocked = false;
			effort.pinned = level;
			effort.lastDecision = { level, reason: "owner-selected" };
		} else if (effort.maxLocked) {
			effort.maxLocked = false;
			effort.lastDecision = { level: level || "high", reason: "owner-left-max" };
		} else {
			// Unsupported/off-ish level: do not keep an old pin that would fight the owner.
			effort.pinned = null;
		}
		effort.lastAppliedLevel = level;
		refreshStatus(ctx);
	});

	pi.on("session_compact", async (event, ctx) => {
		// After compaction old results may no longer be in context; do not claim "unchanged".
		metrics.resultHashes.clear();
		const ev: any = event || {};
		emit("compact", {
			reason: ev.reason ? redactSecrets(ev.reason, 80) : null,
			tokensBefore: Number(ev.tokensBefore ?? ev.preparation?.tokensBefore ?? 0) || undefined,
			compactionCalls: metrics.compactionCalls,
			compactionCacheRead: metrics.compactionCacheRead,
		}, ctx);
		refreshStatus(ctx);
	});

	pi.on("cache_warming_decision", async () => ({ action: "stop" as const }));

	let payloadDebugCounter = 0;
	if (DEBUG_LOG && process.env.SCODE_DEBUG_PAYLOAD) {
		pi.on("before_provider_request", async (event: any) => {
			try {
				const out = `${DEBUG_LOG}.payload-${++payloadDebugCounter}.json`;
				await fs.writeFile(out, JSON.stringify(event?.payload ?? null, null, 1), { mode: 0o600 });
			} catch { /* ignore */ }
		});
	}

	pi.on("before_agent_start", async (event, ctx) => {
		debugLog("before_agent_start:enter", {
			messageType: event.messageType,
			prompt: String((event as any).prompt ?? "").slice(0, 80),
			sysLen: (event.systemPrompt || "").length,
			hasRules: (event.systemPrompt || "").includes("## SCode efficiency rules"),
			level: String(pi.getThinkingLevel?.() ?? "?"),
			adaptive: effort.adaptive,
			maxLocked: effort.maxLocked,
			pinned: effort.pinned,
			hasPriorRequest: effort.hasPriorRequest,
			lastAppliedLevel: effort.lastAppliedLevel,
		});
		let systemPrompt: string | undefined;
		const basePrompt = event.systemPrompt || "";
		const prompt = COMPACT_PROMPT ? compactSystemPrompt(basePrompt) : basePrompt;
		// Memory snapshot is read once per session and then frozen: later writes apply to
		// the next session, so the system prompt prefix (and provider cache) stays stable.
		if (extras.memoryText === undefined) {
			extras.memoryText = "";
			if (MEMORY_ENABLED) {
				try {
					const snap = await buildMemorySnapshot({ cwd: ctx.cwd, agentDir: AGENT_DIR });
					extras.memoryText = snap.text || "";
					extras.memoryEntries = snap.entries || 0;
				} catch { /* memory is best-effort */ }
			}
		}
		const wasFrozen = extras.promptFrozen;
		extras.promptFrozen = true;
		const rawTaskPrompt = event.messageType === "user" ? String((event as any).prompt || "") : "";
		// Orca prepends context blocks (`[Orca: ...] <<< ... >>>`) to bot messages;
		// classify only the owner's actual text so small prompts stay low/plain.
		const taskPrompt = stripOrcaContext(rawTaskPrompt);
		// Guards are per owner request, not per session: Orca bot chats are long-lived
		// and cumulative limits would permanently lock the bot after enough messages.
		if (event.messageType === "user") {
			metrics.requestTurns = 0;
			metrics.loops.reset();
			metrics.failures.clear();
			metrics.requestStartCostUsd = metrics.costUsd + metrics.subagentCostUsd;
			repeatIntent = detectRepeatIntent(taskPrompt);
		}
		const hasImages = Array.isArray((event as any).images) && (event as any).images.length > 0;
		const orcaContextOnly = !!rawTaskPrompt.trim() && !taskPrompt && /^\s*\[Orca:/.test(rawTaskPrompt);
		const classification = event.messageType === "user"
			? (orcaContextOnly
				? { level: "low" as const, tier: "small" as const, ultra: false, reason: "orca-context-only" }
				: classifyPrompt(taskPrompt, { lastLevel: effort.lastLevel, lastTier: effort.lastTier, hasImages }))
			: null;
		let ownerRequestId: number | undefined;
		if (event.messageType === "user") {
			const rec = recordOwnerRequest(requests, {
				text: rawTaskPrompt,
				delivery: "prompt",
				source: "user",
				tier: classification?.tier,
				at: Date.now(),
			});
			ownerRequestId = rec.entry?.id;
			if (rec.entry && !rec.duplicate) persistRequests();
		}
		let autoUltraTriggered = false;
		if (ULTRA_AVAILABLE && event.messageType === "user" && classification) {
			const autoUltra = decideAutoUltra(classification, { enabled: ultra.enabled, autoSuppressed: ultra.autoSuppressed });
			if (autoUltra.enable) {
				ultra.enabled = true;
				autoUltraTriggered = true;
				if (!wasFrozen) extras.ultraInPrompt = true;
				try {
					pi.appendEntry("scode-state", {
						ultra: ultra.enabled,
						ultraInPrompt: extras.ultraInPrompt,
						autoSuppressed: ultra.autoSuppressed,
						auto: true,
					});
				} catch { /* ignore */ }
			}
			ultra.taskPrompt = taskPrompt;
			ultra.active = ultra.enabled && taskPrompt.trim().length > 0;
			ultra.edits = 0;
			ultra.changedFiles.clear();
			ultra.checkValid = false;
			ultra.checkPassed = false;
			ultra.reviewValid = false;
			ultra.attempts = 0;
			ultra.askedKinds = [];
		}
		if (TRUTH_ENABLED && event.messageType === "user") {
			truth = newTruthState();
			truth.requiresNewTest = NEW_TEST_REQUEST_RE.test(taskPrompt);
		}
		let planMessage: { customType: string; content: string; display: boolean } | undefined;
		if (PLAN_ENABLED && event.messageType === "user") {
			const decision = planModeForPrompt(taskPrompt, { pref: planState.pref, tier: classification?.tier, lean: !!effort.pinned || ORCA_MANUAL_EFFORT });
			planState.mode = decision.mode;
			planState.reason = decision.reason;
			planState.touched = false;
			planState.edits = 0;
			planState.askedKinds = [];
			debugLog("plan-decision", decision);
			if (decision.mode !== "none") {
				planMessage = { customType: "scode-plan", content: planDirective(decision.mode), display: false };
			}
		}
		// Load only the optional SCode tools a task needs: trivial/normal turns keep
		// the lean Pi tool schema, while planned/hard/heavy turns get the full set.
		// Never drop tools mid-session (cache stability); only add missing ones on
		// escalation.
		let loadoutHasOptional = LEGACY;
		if (!LEGACY && event.messageType === "user") {
			const optionalNames = ["scode_map", "scode_memory", "scode_todo", "scode_agent", "scode_worker"];
			const ruleOptionalNames = ["scode_map", "scode_memory", "scode_todo", "scode_agent"];
			const desired: Record<string, boolean> = selectScodeTools({
				tier: classification?.tier ?? effort.lastTier ?? "normal",
				planMode: PLAN_ENABLED ? planState.mode : "none",
				ultra: ultra.enabled || !!classification?.ultra,
				prompt: taskPrompt,
				lean: !!effort.pinned || ORCA_MANUAL_EFFORT,
				orca: ORCA_ENABLED,
			});
			const registered = new Set<string>(((pi as any).getAllTools?.() ?? []).map((t: any) => String(t?.name || "")));
			const active: string[] = ((pi as any).getActiveTools?.() ?? []).map((n: any) => String(n));
			// The Orca coordinator tool carries its own compact guidelines; keep SCode rules
			// out of lean bot turns unless a quality tool is also needed.
			loadoutHasOptional = ruleOptionalNames.some((n) => desired[n] && registered.has(n));
			// Read-only questions do not need edit/write schemas. Trim them for the
			// first turn (never drop other extension tools); restore on a later edit
			// turn in the same session.
			const readOnlyTurn = event.messageType === "user" && looksLikeQuestionOrReadOnly(taskPrompt);
			let nonOptional = active.filter((n) => !optionalNames.includes(n));
			if (readOnlyTurn) {
				nonOptional = nonOptional.filter((n) => n !== "edit" && n !== "write");
			} else if (wasFrozen) {
				for (const n of ["edit", "write"]) {
					if (registered.has(n) && !nonOptional.includes(n)) nonOptional.push(n);
				}
			}
			let next: string[];
			if (!wasFrozen) {
				next = [...nonOptional, ...optionalNames.filter((n) => desired[n] && registered.has(n))];
			} else {
				const missingBase = nonOptional.filter((n) => !active.includes(n));
				const missingOptional = optionalNames.filter((n) => desired[n] && registered.has(n) && !active.includes(n));
				const keepOptional = readOnlyTurn ? active.filter((n) => !optionalNames.includes(n) || desired[n]) : active;
				const additionsList = [...missingBase, ...missingOptional.filter((n) => !keepOptional.includes(n))];
				next = additionsList.length ? [...keepOptional, ...additionsList] : keepOptional;
			}
			if (next.join(",") !== active.join(",")) {
				try {
					(pi as any).setActiveTools?.(next);
					debugLog("tool-loadout", { active: next, firstPrompt: !wasFrozen });
				} catch { /* ignore */ }
			}
		}
		const additions: string[] = [];
		// Skip SCode rules entirely on plain base-tool turns so the prompt matches
		// vanilla Pi (no extra fixed prefix); planned/heavy/Ultra turns pay for them.
		if (loadoutHasOptional && !prompt.includes("## SCode rules")) additions.push(SCODE_RULES);
		if (ULTRA_AVAILABLE && extras.ultraInPrompt && !prompt.includes("## SCode Ultra mode")) additions.push(ULTRA_RULES);
		if (extras.memoryText && !prompt.includes("<memory>")) additions.push("\n\n" + extras.memoryText);
		if (additions.length > 0 || prompt !== basePrompt) systemPrompt = prompt + additions.join("");
		if (classification) effort.lastTier = classification.tier;
		if (event.messageType === "user" && effort.adaptive) {
			if (effort.maxLocked) {
				effort.lastDecision = { level: "max", reason: "owner-max-locked" };
				applyEffort("max", ctx);
			} else if (effort.pinned) {
				effort.lastDecision = { level: effort.pinned, reason: "owner-pinned" };
				applyEffort(effort.pinned, ctx);
			} else {
				const decision = classification ?? classifyPrompt(taskPrompt, { lastLevel: effort.lastLevel, lastTier: effort.lastTier, hasImages });
				let target: SimpleLevel = decision.level;
				let reason = decision.reason;
				const current = String(pi.getThinkingLevel?.() ?? "high");
				// Cache-aware guard: after the first request, switching low<->high changes
				// reasoning_effort and misses the provider cache for the whole prefix.
				// Easy prompts save only a few reasoning tokens on a cache hit, so never
				// downgrade high->low mid-session; let /scode-effort low override explicitly.
				if (CACHE_AWARE_EFFORT && decision.level === "low" && effort.hasPriorRequest && current !== "low") {
					target = "high";
					reason = `cache-safe-keep-high (${decision.reason})`;
				}
				effort.lastLevel = target;
				effort.lastDecision = { level: target, reason };
				applyEffort(target, ctx);
			}
		}
		emit("prompt", {
			messageType: event.messageType,
			requestId: ownerRequestId,
			promptChars: taskPrompt.length,
			promptHash: taskPrompt ? hashText(taskPrompt) : undefined,
			tier: classification?.tier ?? null,
			tierReason: classification?.reason ?? null,
			ultraRecommended: !!classification?.ultra,
			ultra: ultra.enabled,
			ultraAutoTriggered: autoUltraTriggered,
			ultraInPrompt: extras.ultraInPrompt,
			planMode: planState.mode,
			effortMode: !effort.adaptive ? "fixed" : effort.maxLocked ? "max-locked" : effort.pinned ? `pinned-${effort.pinned}` : "auto",
			decidedLevel: effort.lastDecision.level,
			decidedReason: effort.lastDecision.reason,
			currentLevel: String(pi.getThinkingLevel?.() ?? "off"),
			hasImages,
			firstPrompt: !wasFrozen,
		}, ctx);
		debugLog("before_agent_start:exit", { hasSystemPrompt: systemPrompt !== undefined, decision: effort.lastDecision, level: String(pi.getThinkingLevel?.() ?? "?") });
		if (systemPrompt !== undefined || planMessage) {
			const result: { systemPrompt?: string; message?: { customType: string; content: string; display: boolean } } = {};
			if (systemPrompt !== undefined) result.systemPrompt = systemPrompt;
			if (planMessage) result.message = planMessage;
			return result;
		}
	});

	const processMidWorkInput = (event: any, ctx: any) => {
		const raw = String(event?.text || "");
		const taskText = stripOrcaContext(raw);
		if (!taskText.trim()) return { action: "continue" as const };
		const hasImages = Array.isArray(event?.images) && event.images.length > 0;
		const delivery = event?.streamingBehavior === "followUp" ? "followUp" : "steer";
		const classification = classifyPrompt(taskText, { lastLevel: effort.lastLevel, lastTier: effort.lastTier, hasImages });
		const rec = recordOwnerRequest(requests, {
			text: raw,
			delivery,
			source: String(event?.source || "user"),
			tier: classification.tier,
			at: Date.now(),
		});
		if (rec.ignored || rec.duplicate || !rec.entry) return { action: "continue" as const };
		const merged = mergeSteerRequirements({
			text: raw,
			classification,
			planPref: planState.pref,
			lean: !!effort.pinned || ORCA_MANUAL_EFFORT,
			currentPlanMode: PLAN_ENABLED ? planState.mode : "none",
			ultraEnabled: ultra.enabled,
			ultraSuppressed: ultra.autoSuppressed,
			ultraAvailable: ULTRA_AVAILABLE,
			taskPrompt: ultra.taskPrompt,
		});
		const notes: string[] = [];
		let ultraAutoTriggered = false;
		if (TRUTH_ENABLED) {
			// Keep edits/checks from earlier work (still valid if no new edit); reset claim-gate
			// attempts so the new requirement gets its own bounded honesty check.
			truth.requiresNewTest = truth.requiresNewTest || merged.requiresNewTest;
			truth.attempts = 0;
			truth.askedKinds = [];
		}
		if (ULTRA_AVAILABLE) {
			if (merged.ultraAuto) {
				ultra.enabled = true;
				ultraAutoTriggered = true;
			}
			if (ultra.enabled) {
				ultra.taskPrompt = merged.taskPrompt;
				ultra.active = true;
				ultra.attempts = 0;
				ultra.askedKinds = [];
			}
			if (ultraAutoTriggered && !extras.ultraInPrompt) {
				notes.push('Ultra now ON: after the last edit run the smallest relevant check; never claim tests/checks passed without a post-edit exit-0 check; fix real gaps; end with "self-review: ok".');
			}
		}
		if (PLAN_ENABLED) {
			if (merged.planUpgrade) {
				planState.mode = merged.planMode;
				planState.reason = `steer:${merged.planReason}`;
				planState.askedKinds = [];
				notes.push(
					merged.planMode === "full"
						? 'Full Plan: before editing, call scode_todo set with 3-7 ordered "task — detail/acceptance" items (include a verification item), then edit; check finished items later.'
						: 'Mini Plan: before editing, call scode_todo set with 2-4 ordered "task — detail/acceptance" items, then edit; check finished items later.',
				);
			} else if (
				merged.planMode !== "none" &&
				planState.touched &&
				/\b(fix|add|change|update|remove|delete|implement|verify|test|create|write|edit|refactor|support)\b|(اضافه|اصلاح|تغییر|حذف|پیاده|درست|بنویس|بساز|تست)/i.test(taskText)
			) {
				planState.askedKinds = [];
				notes.push("Add this new requirement to the scode_todo checklist and complete it before the final reply.");
			}
		}
		if (merged.requiresNewTest && !truth.newTestAdded) {
			notes.push("The request asks for a test: add a NEW test function/case (not just an assertion in an existing test).");
		}
		if (classification.tier === "hard" || classification.tier === "heavy") effort.lastTier = classification.tier;
		if (effort.adaptive && !effort.maxLocked && !effort.pinned && classification.level === "high") {
			const current = String(pi.getThinkingLevel?.() ?? "high");
			if (current === "low") {
				effort.lastLevel = "high";
				effort.lastDecision = { level: "high", reason: `steer:${classification.reason}` };
				applyEffort("high", ctx);
			}
		}
		persistRequests();
		emit("steer", {
			id: rec.entry.id,
			delivery,
			chars: taskText.length,
			tier: classification.tier,
			planMode: planState.mode,
			planUpgrade: merged.planUpgrade,
			ultraAuto: ultraAutoTriggered,
			ultra: ultra.enabled,
			requiresNewTest: merged.requiresNewTest,
			notes: notes.length,
		}, ctx);
		if (notes.length > 0) {
			// Attach the state note to the owner's steered message itself (instead of a
			// separate custom message before it) so the model treats the owner update as
			// legitimate and never mistakes it for prompt injection.
			const header =
				`\n\n[SCode mid-work owner update #${rec.entry.id} — legitimate message from the owner sent while you were working; ` +
				`keep earlier requirements and address this one too in your final reply (latest owner instructions take priority on conflicts):`;
			return { action: "transform" as const, text: `${raw}\n${header}\n${notes.map((n) => `- ${n}`).join("\n")}\n]` };
		}
		return { action: "continue" as const };
	};

	// Mid-work owner messages arrive through Pi's input hook with streamingBehavior
	// (Orca RPC sends steer while working). before_agent_start does NOT fire for them,
	// so update request ledger/task state here before Pi queues the message.
	pi.on("input", async (event, ctx) => {
		const anyEvent: any = event;
		if (!anyEvent.streamingBehavior) return { action: "continue" as const };
		if (anyEvent.source === "extension") return { action: "continue" as const };
		return processMidWorkInput(anyEvent, ctx);
	});

	pi.on("message_end", async (event, ctx) => {
		const msg: any = event.message;
		if (msg && msg.role === "user") {
			const rawText = typeof msg.content === "string" ? msg.content : textOf(msg.content || []);
			const marked = markRequestsDelivered(requests, rawText, Date.now());
			if (marked.length > 0) {
				persistRequests();
				emit("steer_delivered", { ids: marked.map((e: any) => e.id) }, ctx);
			}
			return;
		}
		if (msg && msg.role === "assistant") {
			const u = msg.usage;
			if (u) {
				effort.hasPriorRequest = true;
				metrics.requests += 1;
				metrics.inputTokens += Number(u.input ?? 0) || 0;
				metrics.outputTokens += Number(u.output ?? 0) || 0;
				metrics.cacheReadTokens += Number(u.cacheRead ?? 0) || 0;
				metrics.cacheWriteTokens += Number(u.cacheWrite ?? 0) || 0;
				metrics.reasoningTokens += Number(u.reasoning ?? 0) || 0;
				const total = Number(u.cost?.total ?? 0);
				if (Number.isFinite(total)) metrics.costUsd += total;
			}
			emit("response", {
				provider: msg.provider ?? ctx?.model?.provider ?? null,
				model: msg.model ?? ctx?.model?.id ?? null,
				thinkingLevel: msg.thinkingLevel ?? String(pi.getThinkingLevel?.() ?? "off"),
				stopReason: msg.stopReason ?? null,
				errorMessage: msg.errorMessage ? redactSecrets(msg.errorMessage, 200) : null,
				durationMs: Number(msg.durationMs ?? 0) || undefined,
				usage: usageSummary(u),
				hasUsage: !!u,
				tier: effort.lastTier,
				ultra: ultra.enabled,
			}, ctx);
			if (isFinalAssistantMessage(msg)) {
				const answered = markRequestsAnswered(requests, Date.now());
				if (answered > 0) persistRequests();
			}
		}
	});

	pi.on("turn_end", async (_event, ctx) => {
		metrics.turns += 1;
		metrics.requestTurns += 1;
		emit("turn", {
			turns: metrics.turns,
			requestTurns: metrics.requestTurns,
			requests: metrics.requests,
			costUsd: metrics.costUsd + metrics.subagentCostUsd,
			tier: effort.lastTier,
			ultra: ultra.enabled,
		}, ctx);
	});

	pi.on("tool_call", async (event, ctx) => {
		const anyEvent: any = event;
		const toolName = String(anyEvent.toolName || "");
		const input = anyEvent.input || {};
		const callId = String(anyEvent.toolCallId ?? "");
		if (callId) toolStarts.set(callId, Date.now());
		emit("tool_call", { toolName, callId: callId || undefined, tier: effort.lastTier, ultra: ultra.enabled }, ctx);

		const totalCost = metrics.costUsd + metrics.subagentCostUsd;
		const requestCost = Math.max(0, totalCost - metrics.requestStartCostUsd);
		if (MAX_USD > 0 && requestCost >= MAX_USD) {
			emit("guard_block", { toolName, guard: "budget", requestCostUsd: requestCost, totalCostUsd: totalCost }, ctx);
			return {
				block: true,
				terminate: true,
				reason: `SCode budget guard: this request cost ~$${requestCost.toFixed(3)} reached SCODE_MAX_USD=${MAX_USD}. Summarize progress; the next message starts a fresh budget.`,
			};
		}

		if (toolName === "read") {
			const limit = Number(input.limit);
			if (!Number.isFinite(limit) || limit <= 0 || limit > MAX_READ_LINES) input.limit = MAX_READ_LINES;
		} else if (toolName === "bash") {
			if (!Number.isFinite(Number(input.timeout)) || Number(input.timeout) <= 0) input.timeout = BASH_TIMEOUT_SEC;
		} else if (toolName === "grep") {
			const limit = Number(input.limit);
			if (!Number.isFinite(limit) || limit <= 0 || limit > MAX_GREP) input.limit = MAX_GREP;
		}

		// If the model batches scode_todo set just before its first edit in the
		// same assistant turn, apply the valid checklist here so the plan gate
		// sees it even though tool_call hooks run before tool execution.
		if (PLAN_ENABLED && planState.mode !== "none" && toolName === "scode_todo" && String(input.action ?? "") === "set" && Array.isArray(input.items)) {
			const candidate = normalizeTodoItems(input.items);
			if (validatePlanItems(candidate, { mode: planState.mode }).ok) {
				todoItems = candidate;
				planState.touched = true;
			}
		}
		// Plan gate: a planned task may not edit/write before a detailed ordered
		// checklist exists in scode_todo.
		if (PLAN_ENABLED && planState.mode !== "none" && (toolName === "edit" || toolName === "write")) {
			const gate = preEditPlanGate({ mode: planState.mode, items: todoItems, touched: planState.touched });
			if (gate) {
				debugLog("plan-gate", { kind: gate.kind, mode: planState.mode });
				emit("guard_block", { toolName, guard: "plan", kind: gate.kind, planMode: planState.mode }, ctx);
				return { block: true, reason: gate.reason };
			}
		}

		const key = callKey(toolName, input);
		const destructive = toolName === "bash" && isDestructiveBash(String(input.command ?? ""));
		if ((!repeatIntent || destructive) && metrics.loops.check(key)) {
			emit("guard_block", { toolName, guard: "loop", limit: LOOP_LIMIT, turns: metrics.requestTurns, totalTurns: metrics.turns, repeatIntent, destructive }, ctx);
			return {
				block: true,
				reason: `SCode loop guard: this exact ${toolName} call repeated ${LOOP_LIMIT} times with the same result and made no progress. Change the input/approach, or explain the blocker and what you need instead of retrying.`,
			};
		}
		const fails = metrics.failures.get(key) || 0;
		if (fails >= STORM_LIMIT) {
			metrics.failures.delete(key);
			emit("guard_block", { toolName, guard: "storm", failures: fails }, ctx);
			return {
				block: true,
				reason: `SCode storm breaker: this exact ${toolName} call already failed ${STORM_LIMIT} times. Change the input/approach or explain the blocker instead of retrying.`,
			};
		}
		return;
	});

	const saveSpill = async (text: string): Promise<string> => {
		try {
			const p = path.join(os.tmpdir(), `scode-tool-${process.pid}-${++metrics.outputCounter}.txt`);
			await fs.writeFile(p, text, { mode: 0o600 });
			return p;
		} catch {
			return "";
		}
	};

	pi.on("tool_result", async (event, ctx) => {
		const anyEvent: any = event;
		const toolName = String(anyEvent.toolName || "");
		const input: Record<string, unknown> = anyEvent.input || {};
		const key = callKey(toolName, input);
		const callId = String(anyEvent.toolCallId ?? "");
		const startedAt = callId ? toolStarts.get(callId) : undefined;
		if (callId) toolStarts.delete(callId);

		if (anyEvent.isError) {
			metrics.failures.set(key, (metrics.failures.get(key) || 0) + 1);
		} else {
			metrics.failures.delete(key);
		}

		// Ultra gate: track edits, verification runs, and independent reviews.
		if (ULTRA_AVAILABLE && ultra.enabled) {
			if (!anyEvent.isError && (toolName === "edit" || toolName === "write")) {
				ultra.edits += 1;
				const p = String((input as any).path ?? (input as any).file_path ?? "");
				if (p) ultra.changedFiles.add(p);
				ultra.checkValid = false;
				ultra.checkPassed = false;
				ultra.reviewValid = false;
			} else if (toolName === "bash") {
				if (isVerifyCommand(String((input as any).command ?? ""))) {
					ultra.checkValid = true;
					ultra.checkPassed = !anyEvent.isError;
				}
			} else if (toolName === "scode_agent" && String((input as any).mode) === "review" && !anyEvent.isError) {
				ultra.reviewValid = true;
			}
		}

		if (PLAN_ENABLED && planState.mode !== "none" && !anyEvent.isError && (toolName === "edit" || toolName === "write")) {
			planState.edits += 1;
		}

		const rawContent = anyEvent.content || [];
		const originalText = textOf(rawContent);
		const destructive = toolName === "bash" && isDestructiveBash(String(input.command ?? ""));
		const loopState = repeatIntent && !destructive
			? { count: 0, looped: false }
			: metrics.loops.observe(key, originalText, !!anyEvent.isError);
		if (loopState.looped) {
			emit("loop_detected", { toolName, limit: LOOP_LIMIT, repeats: loopState.count, turns: metrics.requestTurns }, ctx);
		}
		// Truth gate: track edits and verification commands for every task (not only
		// Ultra), so success claims can be checked locally with zero extra requests.
		if (TRUTH_ENABLED) {
			truth.seq += 1;
			if (!anyEvent.isError && (toolName === "edit" || toolName === "write")) {
				truth.edits += 1;
				truth.lastEditSeq = truth.seq;
				if (TRUTH_ENABLED && truth.requiresNewTest && !truth.newTestAdded && addedNewTestFunction(toolName, input)) {
					truth.newTestAdded = true;
				}
			} else if (toolName === "bash") {
				const cmd = String((input as any).command ?? "");
				if (isVerifyCommand(cmd)) {
					truth.checkValid = true;
					truth.lastCheckSeq = truth.seq;
					truth.checkPassed = !anyEvent.isError;
					truth.lastCheckCommand = cmd.slice(0, 200);
					truth.lastCheckOutput = originalText.slice(-2000);
				}
			}
		}
		emit("tool_result", {
			toolName,
			callId: callId || undefined,
			ok: !anyEvent.isError,
			durationMs: startedAt ? Date.now() - startedAt : undefined,
			outputChars: originalText.length,
			tier: effort.lastTier,
			ultra: ultra.enabled,
		}, ctx);
		if (!originalText) return;
		const images = rawContent.filter((c: any) => c && c.type !== "text");
		let text = originalText;
		let preChanged = false;
		if (toolName === "bash") {
			const stripped = stripAnsi(text);
			if (stripped !== text) {
				text = stripped;
				preChanged = true;
			}
		}

		// Local result cache: identical repeated read-only calls whose result text
		// did not change are already in history; omit the duplicate payload.
		if ((toolName === "read" || toolName === "scode_map") && !anyEvent.isError && images.length === 0) {
			const hash = createHash("sha1").update(text).digest("hex");
			if (metrics.resultHashes.get(key) === hash) {
				metrics.dedupeHits += 1;
				const marker = `[scode] identical ${toolName}; content unchanged since the previous identical call and is already in history. Output omitted to save tokens.`;
				metrics.charsSaved += Math.max(0, text.length - marker.length);
				return { content: [{ type: "text", text: marker }] };
			}
			metrics.resultHashes.set(key, hash);
			if (metrics.resultHashes.size > 500) {
				const first = metrics.resultHashes.keys().next().value;
				if (first !== undefined) metrics.resultHashes.delete(first);
			}
		}

		const hint = anyEvent.isError ? errorHint(toolName, text) : "";
		let outText = text;
		let shaped = false;

		// Test-run digest: keep failures/errors/summary, drop repetitive pass lines.
		if (TEST_DIGEST && toolName === "bash") {
			const command = String(input.command ?? "");
			if (isTestCommand(command)) {
				const d = digestTestOutput(text);
				if (d.applied) {
					const savedPath = await saveSpill(text);
					const bodyBudget = Math.max(1500, MAX_TEXT_CHARS - 350);
					const ht = headTail(d.text, bodyBudget);
					const body = ht.changed
						? ht.head + `\n… [scode] test digest body omitted ${ht.omitted} chars` + (savedPath ? `; full output: ${savedPath}` : "") + "\n" + ht.tail
						: d.text;
					const header = `[scode] test digest: kept ${d.keptLines}/${d.totalLines} lines, suppressed ${d.noiseLines} passing/noise lines` +
						(savedPath ? `; full output: ${savedPath}` : "") + "\n";
					outText = header + body + (hint ? `\n${hint}` : "");
					metrics.digests += 1;
					metrics.charsSaved += Math.max(0, originalText.length - outText.length);
					shaped = true;
				}
			}
		}

		// Generic cap: head + tail, full output spilled to a private temp file.
		if (!shaped && outText.length > MAX_TEXT_CHARS) {
			const ht = headTail(outText, MAX_TEXT_CHARS);
			const savedPath = await saveSpill(text);
			const marker = `\n… [scode] omitted ${ht.omitted} chars of ${toolName} output` +
				(savedPath ? `; full output: ${savedPath}` : "") +
				`. Narrow the request (offset/limit or grep) if you need the middle.\n`;
			outText = ht.head + marker + ht.tail + (hint ? `\n${hint}` : "");
			metrics.charsSaved += Math.max(0, originalText.length - outText.length);
			shaped = true;
		} else if (!shaped && hint) {
			outText = text + `\n${hint}`;
			shaped = true;
		}

		if (shaped) {
			return { content: [{ type: "text", text: outText }, ...images] };
		}
		if (preChanged) {
			return { content: [{ type: "text", text }, ...images] };
		}
		return;
	});

	// Cache-safe compaction: reuse the same system prompt/tools and the older
	// conversation prefix, then append the summarization instruction. This lets
	// the provider read its cached prefix instead of paying for a fresh
	// serialized summarization context. Falls back to Pi default on any failure.
	pi.on("session_before_compact", async (event, ctx) => {
		if (!CACHE_SAFE_COMPACT) return;
		const anyEvent: any = event;
		const prep = anyEvent.preparation;
		if (!prep || !ctx.model) return;
		const older = [
			...(Array.isArray(prep.messagesToSummarize) ? prep.messagesToSummarize : []),
			...(Array.isArray(prep.turnPrefixMessages) ? prep.turnPrefixMessages : []),
		];
		if (older.length === 0) return;
		try {
			const model: any = ctx.model;
			const systemPrompt = ctx.getSystemPrompt();
			const activeNames: string[] = (pi as any).getActiveTools?.() ?? [];
			const allTools: any[] = ((pi as any).getAllTools?.() ?? []) as any[];
			const byName = new Map(allTools.map((t) => [t.name, t]));
			const tools = activeNames
				.map((name) => byName.get(name))
				.filter(Boolean)
				.map((t: any) => ({
					name: t.name,
					description: t.description,
					parameters: t.parameters,
				}));
			const llmMessages = (convertToLlm(older as any) as any[]).filter((m) => m && m.role !== "system");
			const previous = prep.previousSummary ? String(prep.previousSummary).slice(0, 4000) : "";
			const currentPrompt = [...requests.entries].reverse().find((e: any) => e.delivery === "prompt" && e.status !== "answered");
			const openSteers = requests.entries.filter((e: any) => e.delivery !== "prompt" && e.status !== "answered").slice(-5);
			const snapRequests = [...(currentPrompt ? [currentPrompt] : []), ...openSteers];
			const requestNote = snapRequests.length
				? `\n\nActive owner requests (do not forget; keep every one in the summary):\n` +
					snapRequests.map((e: any) => `- #${e.id} [${e.delivery}/${e.status}]: ${String(e.text).slice(0, 200)}`).join("\n")
				: "";
			const instruction =
				`The messages above are the older portion of an active SCode coding session and are about to be compacted. ` +
				`Create a concise structured checkpoint summary that another LLM will use to continue the work.\n\n` +
				`Use this structure:\n## Goal\n## Constraints & Preferences\n## Progress (Done / In Progress / Blocked)\n` +
				`## Key Decisions\n## Next Steps\n## Critical Context\n\n` +
				`Include changed and read file paths, checks run with their results, errors/blockers, and exact next steps. ` +
				`Do not repeat or re-summarize old summaries; merge only new facts. Keep it under ~700 words and do not call tools.` +
				requestNote +
				(previous ? `\n\n<previous-summary>\n${previous}\n</previous-summary>` : "");
			const messages = [
				...llmMessages,
				{ role: "user", content: [{ type: "text", text: instruction }], timestamp: Date.now() },
			];
			const curLevel = String(pi.getThinkingLevel?.() ?? "high");
			const options: any = {
				signal: anyEvent.signal ?? ctx.signal,
				maxTokens: 4096,
				sessionId: ctx.sessionManager.getSessionId(),
				cacheRetention: "short",
			};
			// streamSimple maps provider-neutral `reasoning` to each API (main requests use it too).
			if (model.reasoning) options.reasoning = curLevel === "max" ? "max" : curLevel === "low" ? "low" : "high";
			const stream: any = ctx.modelRegistry.streamSimple(model, { systemPrompt, tools, messages } as any, options);
			const response: any = await stream.result();
			if (!response || response.stopReason === "error" || response.stopReason === "aborted") return;
			if (anyEvent.signal?.aborted) return;
			const summary = (response.content || [])
				.filter((c: any) => c && c.type === "text" && typeof c.text === "string")
				.map((c: any) => c.text)
				.join("\n")
				.trim();
			if (!summary) return;
			metrics.compactionCalls += 1;
			metrics.compactionCacheRead += Number(response.usage?.cacheRead ?? 0) || 0;
			debugLog("cache-safe-compact:ok", { usage: response.usage ?? null, messages: llmMessages.length + 1 });
			emit("compact_safe", {
				messages: llmMessages.length + 1,
				tokensBefore: Number(prep.tokensBefore ?? 0) || undefined,
				usage: usageSummary(response.usage),
			}, ctx);
			return {
				compaction: {
					summary,
					firstKeptEntryId: prep.firstKeptEntryId,
					tokensBefore: prep.tokensBefore,
					usage: response.usage,
					details: { scodeCacheSafe: true },
				},
			};
		} catch (error: any) {
			debugLog("cache-safe-compact:fallback", { error: String(error?.message || error).slice(0, 300) });
			return; // fallback to Pi default compaction
		}
	});

	// Compact project map tool (always available; ~70 tokens of schema).
	// Legacy profile keeps the phase-1/2 schema (no content search) for honest A/B runs.
	pi.registerTool({
		name: "scode_map",
		label: "SCode map",
		description: LEGACY
			? "Locate files/symbols (name@line) from the cached project map. Args: dir, query."
			: "Locate files, symbols (name@line), or content hits (file:line preview) from the cached project index. Omit args for root map.",
		promptSnippet: "scode_map: locate files/symbols/content hits via the cached project index",
		promptGuidelines: [
			"For a named symbol/string call scode_map({content:\"term\"}) first; for layout call with no args or dir. Read only the hit files/lines; do not bash ls/find/grep just to explore.",
		],
		parameters: LEGACY
			? Type.Object({
					dir: Type.Optional(Type.String()),
					query: Type.Optional(Type.String()),
				})
			: Type.Object({
					dir: Type.Optional(Type.String()),
					query: Type.Optional(Type.String()),
					content: Type.Optional(Type.String()),
					regex: Type.Optional(Type.Boolean()),
				}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			try {
				const p: any = params;
				const out = LEGACY
					? await lookup(ctx.cwd, { dir: p.dir, query: p.query })
					: await lookup(ctx.cwd, { dir: p.dir, query: p.query, content: p.content, regex: p.regex });
				return {
					content: [{ type: "text", text: out }],
					details: { dir: p.dir, query: p.query, content: p.content },
				};
			} catch (error: any) {
				return {
					content: [{ type: "text", text: `scode_map failed: ${error?.message || String(error)}` }],
					details: { error: true },
					isError: true,
				};
			}
		},
	});

	// ---- Phase 3: persistent memory tool ----
	if (MEMORY_ENABLED) {
		pi.registerTool({
			name: "scode_memory",
			label: "SCode memory",
			description:
				"Persistent notes across sessions: project (.scode/MEMORY.md), global (MEMORY.md), user (USER.md). action: search|add|replace|remove|list; scope; text; old. Never store secrets; saved notes inject next session, not this cached prompt.",
			promptSnippet: "scode_memory: search or save durable project/global/user notes",
			promptGuidelines: [
				"Search scode_memory before assuming project conventions; save only lasting non-secret facts.",
			],
			parameters: Type.Object({
				action: Type.Union([
					Type.Literal("search"), Type.Literal("add"), Type.Literal("replace"), Type.Literal("remove"), Type.Literal("list"),
				]),
				scope: Type.Optional(Type.Union([
					Type.Literal("project"), Type.Literal("global"), Type.Literal("user"), Type.Literal("all"),
				])),
				text: Type.Optional(Type.String()),
				old: Type.Optional(Type.String()),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				try {
					const action = params.action || "search";
					const res: any = await runMemoryAction({
						cwd: ctx.cwd,
						agentDir: AGENT_DIR,
						action,
						scope: params.scope,
						text: params.text,
						old: params.old,
					});
					metrics.memoryOps += 1;
					if (!res.ok) {
						return {
							content: [{ type: "text", text: `scode_memory error: ${res.error}` }],
							details: { ok: false, ...res },
							isError: true,
						};
					}
					let text: string;
					if (action === "search" || action === "list") {
						text = res.text;
					} else if (res.duplicate) {
						text = `Already saved in ${res.scope} memory (no change; ${res.count} entries).`;
					} else if (action === "add") {
						text = `Saved to ${res.scope} memory (${res.count} entries). It will be injected in future sessions; the current session keeps its cached prompt unchanged.`;
					} else {
						text = `${action === "remove" ? "Removed from" : "Replaced in"} ${res.scope} memory (${res.count} entries). Applies in future sessions (current prompt cache stays stable).`;
					}
					return { content: [{ type: "text", text }], details: { ok: true, ...res } };
				} catch (error: any) {
					return {
						content: [{ type: "text", text: `scode_memory failed: ${error?.message || String(error)}` }],
						details: { ok: false, error: true },
						isError: true,
					};
				}
			},
		});
	}

	// ---- Phase 3: todo checklist tool ----
	if (TODO_ENABLED) {
		pi.registerTool({
			name: "scode_todo",
			label: "SCode todo",
			description:
				"Ordered task checklist (max 25); plan items use \"task — detail/acceptance\". action: set|add|start|done|list; items; text (start/done match unique item text, strictly in order).",
			promptSnippet: "scode_todo: short checklist for multi-step tasks (set/start/done/list)",
			promptGuidelines: [
				"Batch scode_todo set (first) with your first edit in the same assistant turn; later mark finished items in one set call with [x] prefixes.",
			],
			parameters: Type.Object({
				action: Type.Union([
					Type.Literal("set"), Type.Literal("add"), Type.Literal("start"), Type.Literal("done"), Type.Literal("list"),
				]),
				items: Type.Optional(Type.Array(Type.String())),
				text: Type.Optional(Type.String()),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
				const res: any = applyTodoAction(todoItems, {
					action: params.action || "list",
					items: params.items,
					text: params.text,
				});
				if (!res.ok) {
					return { content: [{ type: "text", text: `scode_todo error: ${res.error}` }], details: res, isError: true };
				}
				todoItems = res.items;
				let planNote = "";
				if (PLAN_ENABLED && planState.mode !== "none" && (params.action === "set" || params.action === "add")) {
					planState.touched = true;
					const check = validatePlanItems(todoItems, { mode: planState.mode });
					if (!check.ok) {
						planNote = `\nPlan check (${planState.mode}): ${check.errors.slice(0, 4).join("; ")}. Fix the checklist with scode_todo before editing.`;
					}
				}
				try { pi.appendEntry("scode-todo", { items: todoItems }); } catch { /* ignore */ }
				return { content: [{ type: "text", text: res.text + planNote }], details: { items: todoItems, planMode: planState.mode, planErrors: planNote ? validatePlanItems(todoItems, { mode: planState.mode }).errors : [] } };
			},
		});
	}

	// ---- Phase 3: fresh-context subagent tool (scout/plan/review) ----
	if (AGENT_ENABLED) {
		pi.registerTool({
			name: "scode_agent",
			label: "SCode agent",
			description:
				"Fresh-context child agent (read-only, does not modify session) returns a concise report. mode: scout (find/summarize), plan (implementation plan), review (independent review of changes); prompt; optional context (changed files, checks, constraints).",
			promptSnippet: "scode_agent: fresh-context scout/plan/review helper (bounded cost)",
			promptGuidelines: [
				"Use scode_agent for broad unknowns (scout) or independent review of risky/multi-file edits (review); include task, changed files, and check results.",
			],
			parameters: Type.Object({
				mode: Type.Union([Type.Literal("scout"), Type.Literal("plan"), Type.Literal("review")]),
				prompt: Type.String(),
				context: Type.Optional(Type.String()),
			}),
			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				const modeName = String(params.mode || "");
				const spec = AGENT_MODES[modeName];
				if (!spec) {
					return { content: [{ type: "text", text: "scode_agent error: mode must be scout, plan, or review" }], details: { error: true }, isError: true };
				}
				const task = String(params.prompt ?? "").trim();
				if (!task) {
					return { content: [{ type: "text", text: "scode_agent error: prompt is required" }], details: { error: true }, isError: true };
				}
				if (task.length > 8000) {
					return {
						content: [{ type: "text", text: `scode_agent error: prompt too long (${task.length} > 8000 chars); summarize the task/context first.` }],
						details: { error: true },
						isError: true,
					};
				}
				const contextText = String(params.context ?? "").trim().slice(0, 8000);
				const fullPrompt =
					`${spec.instructions}\n\n## Task\n${task}` + (contextText ? `\n\n## Context\n${contextText}` : "");
				const childEnv: NodeJS.ProcessEnv = { ...process.env };
				delete childEnv.SCODE_DEBUG_LOG;
				delete childEnv.SCODE_DEBUG_PAYLOAD;
				Object.assign(childEnv, {
					PI_CODING_AGENT_DIR: AGENT_DIR,
					SCODE_CHILD: "1",
					SCODE_ULTRA: "0",
					SCODE_ADAPTIVE_EFFORT: "0",
					SCODE_MEMORY: "0",
					SCODE_AGENT: "0",
					SCODE_MAX_USD: String(spec.maxUsd),
					SCODE_MAX_TOOL_CHARS: "6000",
				});
				const extEntry = path.join(AGENT_DIR, "extensions", "scode", "index.ts");
				const args: string[] = [];
				if (existsSync(extEntry)) args.push("--no-extensions", "-e", extEntry);
				args.push(
					"--mode", "json", "--print", "--no-session",
					"--no-skills", "--no-context-files", "--no-prompt-templates", "--no-themes", "--no-mcp",
					"--tools", spec.tools,
					"--thinking", spec.thinking,
				);
				try {
					if (ctx?.model?.provider && ctx?.model?.id) args.push("--model", `${ctx.model.provider}/${ctx.model.id}`);
				} catch { /* ignore */ }
				args.push("--", fullPrompt);
				const startedAt = Date.now();
				const run = await runChildPi({
					piBin: resolvePiBin(),
					args,
					cwd: ctx.cwd,
					env: childEnv,
					timeoutMs: spec.timeoutMs,
					signal,
				});
				const parsed = parseChildJsonl(run.stdout);
				metrics.subagentRuns += 1;
				metrics.subagentCostUsd += parsed.usage.costUsd;
				const usageForPi = {
					input: parsed.usage.input,
					output: parsed.usage.output,
					cacheRead: parsed.usage.cacheRead,
					cacheWrite: parsed.usage.cacheWrite,
					totalTokens: parsed.usage.totalTokens || parsed.usage.input + parsed.usage.output + parsed.usage.cacheRead + parsed.usage.cacheWrite,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: parsed.usage.costUsd },
				};
				if (usageForPi.totalTokens > 0) {
					try {
						(pi as any).appendUsage?.({
							kind: "subagent",
							provider: parsed.provider || ctx?.model?.provider || "",
							model: parsed.model || ctx?.model?.id || "",
							usage: usageForPi,
							note: `scode_agent:${modeName}`,
						});
					} catch { /* usage reporting is best-effort */ }
				}
				const elapsedMs = Date.now() - startedAt;
				debugLog("scode_agent", {
					mode: modeName,
					turns: parsed.turns,
					costUsd: parsed.usage.costUsd,
					elapsedMs,
					code: run.code,
					timedOut: run.timedOut,
					overflow: run.overflow,
					error: parsed.error || run.spawnError || "",
				});
				let failure = "";
				if (run.spawnError) failure = `spawn failed: ${run.spawnError}`;
				else if (run.aborted) failure = "aborted";
				else if (run.timedOut) failure = `timed out after ${Math.round(spec.timeoutMs / 1000)}s`;
				else if (run.overflow) failure = "output exceeded buffer limit";
				else if (parsed.error) failure = parsed.error;
				else if (run.code !== 0 && !parsed.finalText) failure = `child exited with code ${run.code}${run.stderr ? `: ${run.stderr.slice(0, 300)}` : ""}`;
				else if (!parsed.finalText) failure = `child returned no final text${run.stderr ? `: ${run.stderr.slice(0, 300)}` : ""}`;
				const header =
					`[scode_agent ${modeName} · ${parsed.turns} turn(s) · in=${parsed.usage.input} cache=${parsed.usage.cacheRead} out=${parsed.usage.output} · $${parsed.usage.costUsd.toFixed(4)} · ${(elapsedMs / 1000).toFixed(1)}s]`;
				if (failure) {
					return {
						content: [{ type: "text", text: `${header}\nFAILED: ${failure}${parsed.finalText ? `\nPartial output:\n${parsed.finalText.slice(0, 2000)}` : ""}` }],
						details: { mode: modeName, error: failure, usage: parsed.usage },
						isError: true,
					};
				}
				const body = parsed.finalText.length > 6000 ? parsed.finalText.slice(0, 5600) + "\n… [scode_agent output truncated]" : parsed.finalText;
				return {
					content: [{ type: "text", text: `${header}\n${body}` }],
					details: { mode: modeName, turns: parsed.turns, usage: parsed.usage, model: parsed.model || null },
				};
			},
		});
	}

	// ---- Orca coordinator: worker brief generation, handoff, and collection ----
	if (ORCA_ENABLED) {
		const workerError = (text: string, details: Record<string, unknown> = {}) => ({
			content: [{ type: "text" as const, text }],
			details: { ok: false, ...details },
			isError: true,
		});
		pi.registerTool({
			name: "scode_worker",
			label: "SCode Orca worker",
			description:
				"Orca coordinator: build a complete worker brief and start/send/list/show/read supervised SCode/Pi workers. action: brief|start|send|list|show|read; start needs title, task, repo and as many quality fields as known (ownerWords, files, nonGoals, golden, invariants, checks); send needs dispatch, subject, body; list/show/read inspect workers.",
			promptSnippet: "scode_worker: brief + start/send/list/show/read supervised Pi workers",
			promptGuidelines: [
				"Delegate repo code work to workers: pass title/task (+repo for new-child) to start; the tool classifies tier (small/normal low, hard/heavy high + Ultra) and renders owner words, scope lock, golden example, checks, skills and evidence rules from the fields you pass.",
				"Send corrections to a worker with action send and its dispatch id; check work with list/show/read; never dispatch Claude/Hermes/DSH, poll/sleep, or start without explicit owner approval for sensitive production/auth/payment/DB/destructive tasks (set sensitive+approval).",
			],
			parameters: Type.Object({
				action: Type.Union([
					Type.Literal("brief"), Type.Literal("start"), Type.Literal("send"),
					Type.Literal("list"), Type.Literal("show"), Type.Literal("read"),
				]),
				title: Type.Optional(Type.String({ description: "Short task title" })),
				task: Type.Optional(Type.String({ description: "One coherent task: goal, steps, done criteria" })),
				ownerWords: Type.Optional(Type.String({ description: "Owner's exact words (verbatim) for this task" })),
				files: Type.Optional(Type.String({ description: "Allowed files/paths, newline or comma separated" })),
				nonGoals: Type.Optional(Type.String({ description: "What must NOT change" })),
				golden: Type.Optional(Type.String({ description: "Golden example: expected numbers/behavior" })),
				invariants: Type.Optional(Type.String({ description: "Behavior that must stay unchanged" })),
				checks: Type.Optional(Type.String({ description: "Exact acceptance check commands" })),
				skills: Type.Optional(Type.String({ description: "Extra required skill ids (newline separated)" })),
				sensitive: Type.Optional(Type.Boolean({ description: "true for production/payment/auth/DB/destructive work" })),
				approval: Type.Optional(Type.String({ description: "Owner's explicit approval quote (required when sensitive)" })),
				worktree: Type.Optional(Type.String({ description: "new-child (default), new-top-level, or existing worktree selector" })),
				repo: Type.Optional(Type.String({ description: "Repo name (required with new-child/new-top-level)" })),
				item: Type.Optional(Type.Number({ description: "Orca Item id" })),
				dispatch: Type.Optional(Type.String({ description: "Worker dispatch id (send/show/read)" })),
				subject: Type.Optional(Type.String({ description: "Message subject (send)" })),
				body: Type.Optional(Type.String({ description: "Correction/instruction message body (send)" })),
				interrupt: Type.Optional(Type.Boolean({ description: "Interrupt worker now (send)" })),
				bot: Type.Optional(Type.String({ description: "Bot name for list when not in Orca bot env" })),
			}),
			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				const p: any = params || {};
				const action = String(p.action || "list");
				try {
					if (action === "brief" || action === "start") {
						const input = {
							title: p.title,
							task: p.task,
							ownerWords: p.ownerWords,
							project: p.repo,
							allowedFiles: p.files,
							nonGoals: p.nonGoals,
							goldenExample: p.golden,
							invariants: p.invariants,
							checks: p.checks,
							skills: p.skills,
							sensitive: p.sensitive === true,
							approval: p.approval,
						};
						const check = validateWorkerBriefInput(input);
						if (!check.ok) return workerError(`scode_worker error: ${check.errors.join("; ")}`, { action });
						const tier = classifyWorkerTier(input);
						const brief = buildWorkerBrief(input);
						if (action === "brief") {
							emit("worker", { action, tier: tier.tier, effort: tier.effort, chars: brief.length }, ctx);
							return {
								content: [{ type: "text", text: `[scode_worker brief · tier=${tier.tier} · effort=${tier.effort} · ultra=${tier.ultra ? "auto ON" : "off"} · ${brief.length} chars]\n${brief}` }],
								details: { ok: true, action, tier: tier.tier, effort: tier.effort, chars: brief.length },
							};
						}
						const specDir = await resolveSpecDir(ctx);
						const specPath = path.join(specDir, `${slugify(String(p.title || "worker"))}-${Date.now().toString(36)}.md`);
						await fs.writeFile(specPath, brief, { mode: 0o600 });
						const built = buildWorkerStartArgs({
							specPath,
							worktree: p.worktree || "new-child",
							repo: p.repo,
							effort: tier.effort,
							item: p.item,
							taskTitle: p.title,
						});
						const run = await runOrcaCommand(built.args, ctx, signal);
						const failure = orcaRunFailure(run);
						if (failure) {
							emit("worker", { action, ok: false, error: failure.slice(0, 120), tier: tier.tier, effort: tier.effort }, ctx);
							return workerError(`scode_worker start failed: ${failure}\nSpec saved: ${specPath}`, { action, specPath });
						}
						const formatted = formatWorkerStart(run.stdout, { effort: tier.effort, tier: tier.tier, specPath });
						if (!formatted.ok) {
							emit("worker", { action, ok: false, dispatchId: null, tier: tier.tier, effort: tier.effort }, ctx);
							return workerError(`${formatted.text}${run.stderr ? `\n${String(run.stderr).slice(0, 300)}` : ""}\nSpec saved: ${specPath}`, { action, specPath });
						}
						try {
							pi.appendEntry("scode-dispatch", {
								dispatchId: formatted.dispatchId || null,
								title: String(p.title || "").slice(0, 200),
								tier: tier.tier,
								effort: tier.effort,
								worktree: p.worktree || "new-child",
								repo: p.repo || null,
								specPath,
								at: Date.now(),
							});
						} catch { /* ignore */ }
						emit("worker", { action, ok: true, dispatchId: formatted.dispatchId || null, tier: tier.tier, effort: tier.effort }, ctx);
						return {
							content: [{ type: "text", text: `${formatted.text}\ntask: ${String(p.title || "").trim()}` }],
							details: { ok: true, action, dispatchId: formatted.dispatchId || null, taskId: formatted.taskId || null, tier: tier.tier, effort: tier.effort, specPath },
						};
					}
					if (action === "send") {
						const built = buildWorkerSendArgs({ dispatch: p.dispatch, subject: p.subject, body: p.body, item: p.item, interrupt: p.interrupt === true });
						const run = await runOrcaCommand(built.args, ctx, signal);
						const failure = orcaRunFailure(run);
						if (failure) {
							emit("worker", { action, ok: false, error: failure.slice(0, 120) }, ctx);
							return workerError(`scode_worker send failed: ${failure}`, { action });
						}
						const formatted = formatWorkerSend(run.stdout, { dispatch: p.dispatch, interrupt: p.interrupt === true });
						emit("worker", { action, ok: formatted.ok, dispatchId: String(p.dispatch || "").slice(0, 80) }, ctx);
						if (!formatted.ok) return workerError(`${formatted.text}${run.stderr ? `\n${String(run.stderr).slice(0, 300)}` : ""}`, { action });
						return { content: [{ type: "text", text: formatted.text }], details: { ok: true, action, messageId: formatted.messageId || null } };
					}
					if (action === "list") {
						const run = await runOrcaCommand(buildWorkerListArgs({ bot: p.bot }), ctx, signal);
						const failure = orcaRunFailure(run);
						if (failure) return workerError(`scode_worker list failed: ${failure}`, { action });
						const formatted = formatWorkerList(run.stdout);
						emit("worker", { action, ok: formatted.ok, total: formatted.total || 0 }, ctx);
						if (!formatted.ok) return workerError(formatted.text, { action });
						return { content: [{ type: "text", text: formatted.text }], details: { ok: true, action, total: formatted.total, counts: formatted.counts } };
					}
					if (action === "show") {
						const run = await runOrcaCommand(buildWorkerShowArgs(p.dispatch), ctx, signal);
						const failure = orcaRunFailure(run);
						if (failure) return workerError(`scode_worker show failed: ${failure}`, { action });
						const formatted = formatWorkerShow(run.stdout);
						emit("worker", { action, ok: formatted.ok }, ctx);
						if (!formatted.ok) return workerError(formatted.text, { action });
						return { content: [{ type: "text", text: formatted.text }], details: { ok: true, action } };
					}
					if (action === "read") {
						const run = await runOrcaCommand(buildWorkerReadArgs(p.dispatch), ctx, signal);
						const failure = orcaRunFailure(run);
						if (failure) return workerError(`scode_worker read failed: ${failure}`, { action });
						const formatted = formatWorkerRead(run.stdout, { maxChars: 4000 });
						emit("worker", { action, ok: formatted.ok }, ctx);
						if (!formatted.ok) return workerError(formatted.text, { action });
						return { content: [{ type: "text", text: formatted.text }], details: { ok: true, action } };
					}
					return workerError(`scode_worker error: unknown action "${action}" (use brief|start|send|list|show|read)`, { action });
				} catch (error: any) {
					const message = String(error?.message || error).slice(0, 300);
					emit("worker", { action, ok: false, error: message.slice(0, 120) }, ctx);
					return workerError(`scode_worker error: ${message}`, { action });
				}
			},
		});
	}

	// ---- Phase 3: Ultra Code verification/review gate + plan check-off gate + truth gate ----
	if (ULTRA_AVAILABLE || PLAN_ENABLED || TRUTH_ENABLED) {
		pi.on("agent_before_settle", async (event, ctx) => {
			const entries: any[] = Array.isArray((event as any).entries) ? [...(event as any).entries] : [];
			// event.entries are boundary drafts; the settled conversation messages
			// (including the final assistant reply) live in event.context.llmMessages.
			const settledMessages: any[] = Array.isArray((event as any).context?.llmMessages)
				? (event as any).context.llmMessages
				: Array.isArray((event as any).context?.contextMessages)
					? (event as any).context.contextMessages
					: [];
			const selfReviewed = hasSelfReviewMarker(settledMessages);
			if (ULTRA_AVAILABLE && ultra.enabled && ultra.active) {
				const decision = gateDecision(
					{
						edits: ultra.edits,
						checkValid: ultra.checkValid,
						checkPassed: ultra.checkPassed,
						reviewValid: ultra.reviewValid || selfReviewed,
						attempts: ultra.attempts,
					},
					{
						reviewMode: ultra.reviewMode,
						changedFiles: ultra.changedFiles.size,
						risky: isRiskyTask(ultra.taskPrompt),
						askedKinds: ultra.askedKinds,
						maxAttempts: Number(process.env.SCODE_ULTRA_MAX_ATTEMPTS || 3),
					},
				);
				if (decision) {
					ultra.attempts += 1;
					ultra.askedKinds.push(decision.kind);
					metrics.gateContinuations += 1;
					debugLog("ultra-gate", {
						kind: decision.kind,
						edits: ultra.edits,
						checkValid: ultra.checkValid,
						checkPassed: ultra.checkPassed,
						reviewValid: ultra.reviewValid || selfReviewed,
						changedFiles: [...ultra.changedFiles],
					});
					emit("ultra_gate", {
						kind: decision.kind,
						edits: ultra.edits,
						changedFiles: ultra.changedFiles.size,
						checkValid: ultra.checkValid,
						checkPassed: ultra.checkPassed,
						reviewValid: ultra.reviewValid || selfReviewed,
						attempts: ultra.attempts,
						tier: effort.lastTier,
					}, ctx);
					entries.push({
						type: "custom_message",
						customType: "scode-ultra-gate",
						content: decision.message,
						display: true,
					});
				}
			}
			if (PLAN_ENABLED && planState.mode !== "none" && !entries.some((e) => e?.customType === "scode-ultra-gate")) {
				const planDecision = planSettleDecision({
					mode: planState.mode,
					items: todoItems,
					edits: planState.edits,
					askedKinds: planState.askedKinds,
				});
				if (planDecision) {
					planState.askedKinds.push(planDecision.kind);
					planState.continuations += 1;
					debugLog("plan-gate", { kind: planDecision.kind, mode: planState.mode, edits: planState.edits });
					emit("plan_gate", { kind: planDecision.kind, mode: planState.mode, edits: planState.edits, tier: effort.lastTier }, ctx);
					entries.push({
						type: "custom_message",
						customType: "scode-plan-gate",
						content: planDecision.message,
						display: true,
					});
				}
			}
			if (TRUTH_ENABLED && !entries.some((e) => ["scode-ultra-gate", "scode-plan-gate", "scode-truth-gate"].includes(e?.customType))) {
				const lastAssistant = [...settledMessages].reverse().find((m) => m?.role === "assistant");
				const content = lastAssistant?.content;
				const finalText = typeof content === "string"
					? content
					: Array.isArray(content)
						? content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n")
						: "";
				const truthDecision = truthGateDecision(
					{
						edits: truth.edits,
						lastEditSeq: truth.lastEditSeq,
						checkValid: truth.checkValid,
						lastCheckSeq: truth.lastCheckSeq,
						checkPassed: truth.checkPassed,
						lastCheckCommand: truth.lastCheckCommand,
						lastCheckOutput: truth.lastCheckOutput,
						attempts: truth.attempts,
						askedKinds: truth.askedKinds,
						requiresNewTest: truth.requiresNewTest,
						newTestAdded: truth.newTestAdded,
					},
					finalText,
					{ askedKinds: truth.askedKinds, maxAttempts: 2 },
				);
				if (truthDecision) {
					truth.attempts += 1;
					truth.askedKinds.push(truthDecision.kind);
					metrics.gateContinuations += 1;
					debugLog("truth-gate", { kind: truthDecision.kind, edits: truth.edits, checkValid: truth.checkValid, checkPassed: truth.checkPassed, newTestAdded: truth.newTestAdded });
					emit("truth_gate", { kind: truthDecision.kind, edits: truth.edits, checkValid: truth.checkValid, checkPassed: truth.checkPassed, newTestAdded: truth.newTestAdded, attempts: truth.attempts, tier: effort.lastTier }, ctx);
					entries.push({
						type: "custom_message",
						customType: "scode-truth-gate",
						content: truthDecision.message,
						display: true,
					});
				}
			}
			if (!entries.some((e) => ["scode-ultra-gate", "scode-plan-gate", "scode-truth-gate", "scode-steer-gate"].includes(e?.customType))) {
				// At settle, a delivered steer without a final reply or a still-queued
				// steer (dropped by an early error/abort) both mean the owner's update
				// was not handled.
				const pendingSteers = [
					...pendingSteerRequests(requests),
					...requests.entries.filter((e: any) => e.delivery !== "prompt" && e.status === "queued"),
				];
				if (pendingSteers.length > 0) {
					const hash = steerGateHash(requests, pendingSteers);
					if (requests.gateAsked !== hash) {
						requests.gateAsked = hash;
						persistRequests();
						emit("steer_gate", { ids: pendingSteers.map((e: any) => e.id) }, ctx);
						entries.push({
							type: "custom_message",
							customType: "scode-steer-gate",
							content:
								"SCode steer check: the owner sent new request(s) while you were working. Address every one before finishing:\n" +
								pendingSteers.map((e: any) => `- #${e.id}: ${e.text}`).join("\n") +
								"\nReply concisely covering each request with real evidence; never ignore or drop one.",
							display: true,
						});
					}
				}
			}
			if (entries.length > 0) return { entries, continue: true };
			return;
		});
	}

	pi.registerCommand("scode-index", {
		description: "Rebuild the SCode project map (.scode/MAP.md and cache)",
		handler: async (_args, ctx) => {
			const built: any = await buildIndex(ctx.cwd, { save: true });
			const dirs = Object.keys(built.index.dirs).length;
			const files = Object.values(built.index.dirs).reduce((n: number, d: any) => n + d.entries.length, 0);
			const s = built.stats || {};
			ctx.ui.notify(
				`SCode map updated: ${dirs} folders, ${files} files; cache dirHits=${s.dirHits ?? 0} parseHits=${s.parseHits ?? 0} (parsed=${s.parseMisses ?? 0})`,
				"info",
			);
		},
	});

	pi.registerCommand("scode-effort", {
		description: "Show/set SCode effort policy: auto (adaptive low/high), low, high, or max (owner-only)",
		handler: async (args, ctx) => {
			const parsed = parseEffortCommand(args);
			if (parsed.action === "status") {
				const cur = String(pi.getThinkingLevel?.() ?? "off");
				ctx.ui.notify(
					`SCode effort: mode=${effort.adaptive ? (effort.maxLocked ? "max-manual" : effort.pinned ? `pinned-${effort.pinned}` : "auto") : "off"} current=${cur} last=${effort.lastDecision.level} (${effort.lastDecision.reason})`,
					"info",
				);
				return;
			}
			if (parsed.action === "usage") {
				ctx.ui.notify("Usage: /scode-effort [auto|low|high|max]", "info");
				return;
			}
			const mode = parsed.mode;
			if (mode === "auto") {
				effort.maxLocked = false;
				effort.pinned = null;
				effort.lastDecision = { level: "auto", reason: "owner-auto" };
				if (ORCA_MANUAL_EFFORT) {
					refreshStatus(ctx);
					ctx.ui.notify("SCode effort: manual in Orca (use the effort selector; adaptive auto is off)", "info");
				} else {
					if (String(pi.getThinkingLevel?.()) === "max") applyEffort("high", ctx);
					else refreshStatus(ctx);
					ctx.ui.notify("SCode effort: adaptive auto enabled (low for easy, high for hard; max only if you choose it)", "info");
				}
			} else if (mode === "max") {
				effort.maxLocked = true;
				effort.pinned = null;
				effort.lastDecision = { level: "max", reason: "owner-command" };
				applyEffort("max", ctx);
				ctx.ui.notify("SCode effort: max locked manually until you choose /scode-effort auto", "info");
			} else {
				effort.maxLocked = false;
				effort.pinned = mode as SimpleLevel;
				effort.lastDecision = { level: mode, reason: "owner-command" };
				applyEffort(mode, ctx);
				ctx.ui.notify(`SCode effort: pinned ${mode} until /scode-effort auto`, "info");
			}
			emit("command", {
				name: "scode-effort",
				mode,
				currentLevel: String(pi.getThinkingLevel?.() ?? "off"),
				pinned: effort.pinned,
				maxLocked: effort.maxLocked,
			}, ctx);
		},
	});

	if (ULTRA_AVAILABLE) {
		pi.registerCommand("scode-ultra", {
			description: "Toggle SCode Ultra mode (verification + independent review gates): on | off | status",
			handler: async (args, ctx) => {
				const parsed = parseUltraCommand(args);
				if (parsed.action === "status") {
					ctx.ui.notify(
						`SCode Ultra: ${ultra.enabled ? "ON" : "OFF"} (prompt-rules=${extras.ultraInPrompt ? "in-system" : "off"}, review=${ultra.reviewMode}, gate=${ultra.active ? "active" : "idle"}, edits=${ultra.edits}, checks=${ultra.checkValid ? (ultra.checkPassed ? "pass" : "fail") : "none"}, review=${ultra.reviewValid ? "done" : "none"}, continuations=${metrics.gateContinuations})`,
						"info",
					);
					return;
				}
				if (parsed.action === "usage") {
					ctx.ui.notify(ultraCommandUsage(), "info");
					return;
				}
				const on = !!parsed.on;
				ultra.enabled = on;
				// Orca syncs its launch `ultracode` option by sending `/scode-ultra off`
				// at session start. In Orca manual sessions that must not disable the
				// tier-based auto-Ultra policy on later hard/heavy prompts; the owner
				// effort selector remains the manual override.
				ultra.autoSuppressed = !on && !ORCA_MANUAL_EFFORT;
				if (!on) ultra.active = false;
				if (!extras.promptFrozen) {
					extras.ultraInPrompt = on;
				} else {
					const msg = on
						? ULTRA_RULES
						: "Ultra mode is now OFF. Ignore earlier Ultra workflow instructions for this session; normal SCode efficiency rules apply.";
					try {
						await pi.sendMessage({ customType: "scode-ultra", content: msg, display: false }, { deliverAs: "nextTurn", triggerTurn: false });
					} catch { /* ignore */ }
				}
				try {
					pi.appendEntry("scode-state", {
						ultra: ultra.enabled,
						ultraInPrompt: extras.ultraInPrompt,
						autoSuppressed: ultra.autoSuppressed,
					});
				} catch { /* ignore */ }
				emit("command", {
					name: "scode-ultra",
					on,
					autoSuppressed: ultra.autoSuppressed,
					ultraInPrompt: extras.ultraInPrompt,
				}, ctx);
				ctx.ui.notify(
					on
						? "SCode Ultra: ON (verify after edits; independent fresh-context review for risky/multi-file changes). Cache-safe: rules apply from the next turn."
						: "SCode Ultra: OFF (normal SCode efficiency rules; hard prompts will not auto-enable Ultra until you run /scode-ultra on).",
					"info",
				);
			},
		});
	}

	if (PLAN_ENABLED) {
		pi.registerCommand("scode-plan", {
			description: "Plan mode: auto (Mini Plan for medium prompts, Full Plan for complex) | off | mini | full | status",
			handler: async (args, ctx) => {
				const parsed = parsePlanCommand(args);
				if (parsed.action === "status") {
					ctx.ui.notify(
						`SCode plan: pref=${planState.pref} current=${planState.mode} (${planState.reason}; checklist ${planState.touched ? "written" : "not written yet"}) ${renderPlanProgress(todoItems)}; continuations=${planState.continuations}`,
						"info",
					);
					return;
				}
				if (parsed.action === "usage") {
					ctx.ui.notify(planCommandUsage(), "info");
					return;
				}
				planState.pref = parsed.mode as PlanPref;
				try { pi.appendEntry("scode-plan-pref", { pref: planState.pref }); } catch { /* ignore */ }
				emit("command", { name: "scode-plan", pref: planState.pref }, ctx);
				ctx.ui.notify(
					parsed.mode === "auto"
						? "SCode plan: auto (Mini Plan for medium 3-4 task prompts, Full Plan for complex tasks, off for simple/read-only prompts)."
						: parsed.mode === "off"
							? "SCode plan: off (no automatic checklist gate)."
							: parsed.mode === "mini"
								? "SCode plan: mini (every coding task writes a short ordered checklist before edits)."
								: "SCode plan: full (every coding task writes a detailed plan with verification before edits).",
					"info",
				);
			},
		});
	}

	if (MEMORY_ENABLED) {
		pi.registerCommand("scode-memory", {
			description: "Show persistent SCode memory: [all|project|global|user] or search <query>",
			handler: async (args, ctx) => {
				const raw = String(args ?? "").trim();
				const parts = raw.split(/\s+/).filter(Boolean);
				try {
					if (parts.length === 0) {
						ctx.ui.notify(await listMemory({ cwd: ctx.cwd, agentDir: AGENT_DIR, scope: "all" }), "info");
						return;
					}
					const first = parts[0].toLowerCase();
					if (MEMORY_SCOPES.includes(first) || first === "all") {
						ctx.ui.notify(await listMemory({ cwd: ctx.cwd, agentDir: AGENT_DIR, scope: first }), "info");
						return;
					}
					if (first === "search") {
						const q = parts.slice(1).join(" ");
						const res: any = await runMemoryAction({ cwd: ctx.cwd, agentDir: AGENT_DIR, action: "search", scope: "all", text: q });
						ctx.ui.notify(res.ok ? res.text : `SCode memory error: ${res.error}`, "info");
						return;
					}
					ctx.ui.notify("Usage: /scode-memory [all|project|global|user] | search <query>", "info");
				} catch (error: any) {
					ctx.ui.notify(`SCode memory error: ${error?.message || String(error)}`, "error");
				}
			},
		});
		pi.registerCommand("scode-remember", {
			description: "Save a durable note to persistent memory: [project|global|user] <text>",
			handler: async (args, ctx) => {
				const raw = String(args ?? "").trim();
				let parts = raw.split(/\s+/).filter(Boolean);
				let scope = "project";
				if (parts.length > 1 && MEMORY_SCOPES.includes(parts[0].toLowerCase())) {
					scope = parts[0].toLowerCase();
					parts = parts.slice(1);
				}
				const res: any = await runMemoryAction({ cwd: ctx.cwd, agentDir: AGENT_DIR, action: "add", scope, text: parts.join(" ") });
				if (!res.ok) ctx.ui.notify(`SCode memory: ${res.error}`, "error");
				else if (res.duplicate) ctx.ui.notify(`SCode memory (${scope}): already saved.`, "info");
				else ctx.ui.notify(`SCode memory (${scope}): saved (${res.count} entries). Applies to future sessions; current prompt cache stays stable.`, "info");
			},
		});
		pi.registerCommand("scode-forget", {
			description: "Remove an entry from persistent memory: [project|global|user] <unique substring>",
			handler: async (args, ctx) => {
				const raw = String(args ?? "").trim();
				let parts = raw.split(/\s+/).filter(Boolean);
				let scope = "project";
				if (parts.length > 1 && MEMORY_SCOPES.includes(parts[0].toLowerCase())) {
					scope = parts[0].toLowerCase();
					parts = parts.slice(1);
				}
				const res: any = await runMemoryAction({ cwd: ctx.cwd, agentDir: AGENT_DIR, action: "remove", scope, old: parts.join(" ") });
				if (!res.ok) ctx.ui.notify(`SCode memory: ${res.error}`, "error");
				else ctx.ui.notify(`SCode memory (${scope}): removed (${res.count} entries left). Applies to future sessions.`, "info");
			},
		});
	}

	pi.registerCommand("scode-status", {
		description: "Show SCode session cost, cache hits, effort, turns, and guard limits",
		handler: async (_args, ctx) => {
			const usage = ctx.getContextUsage?.();
			const ctxText = usage?.tokens != null ? `context ~${Math.round(usage.tokens / 1000)}k` : "";
			const promptTotal = metrics.inputTokens + metrics.cacheReadTokens;
			const hitRate = promptTotal > 0 ? `${Math.round((metrics.cacheReadTokens / promptTotal) * 100)}%` : "n/a";
			const mode = !effort.adaptive ? "fixed" : effort.maxLocked ? "max-manual" : effort.pinned ? `pinned-${effort.pinned}` : "auto";
			const compact = metrics.compactionCalls > 0 ? `, compaction cacheRead ${metrics.compactionCacheRead}` : "";
			const totalCost = metrics.costUsd + metrics.subagentCostUsd;
			const pendingSteers = pendingSteerRequests(requests);
			const extra = [
				metrics.subagentRuns > 0 ? `subagents ${metrics.subagentRuns} ($${metrics.subagentCostUsd.toFixed(4)})` : "",
				`requests ${requests.entries.length}${pendingSteers.length ? ` (${pendingSteers.length} steer pending)` : ""}`,
				ORCA_ENABLED ? "worker tool on" : "",
				ULTRA_AVAILABLE ? `ultra ${ultra.enabled ? "on" : "off"}${metrics.gateContinuations ? ` (gates ${metrics.gateContinuations})` : ""}` : "",
				PLAN_ENABLED ? `plan ${planState.pref}/${planState.mode === "none" ? "-" : planState.mode}${planState.mode !== "none" ? ` (${renderPlanProgress(todoItems)})` : ""}` : "",
				MEMORY_ENABLED ? `memory ${extras.memoryEntries} entries` : "",
				metrics.memoryOps > 0 ? `memory ops ${metrics.memoryOps}` : "",
			].filter(Boolean).join(", ");
			ctx.ui.notify(
				`SCode: ~$${totalCost.toFixed(3)}${ctxText ? `, ${ctxText}` : ""}, cache hit ${hitRate} (${metrics.cacheReadTokens}/${promptTotal}), ` +
					`effort ${mode}/${pi.getThinkingLevel?.() ?? "?"} (${effort.lastDecision.level}:${effort.lastDecision.reason}), ` +
					`turns ${metrics.requestTurns} (session ${metrics.turns}, no cap), loop guard ${LOOP_LIMIT > 0 ? LOOP_LIMIT : "off"}, dedupe ${metrics.dedupeHits}, digest ${metrics.digests}, saved ${metrics.charsSaved} chars${compact}${extra ? ", " + extra : ""}`,
				"info",
			);
		},
	});
}
