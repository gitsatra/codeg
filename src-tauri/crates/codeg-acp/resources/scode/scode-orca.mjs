// SCode + Orca worker orchestration helpers.
// Pure/token-free builders for complete worker briefs, owner-policy CLI args
// (SCode/Pi + DeepSeek V4.1 Flash, tiered low/high effort), and concise
// parsing of Orca worker list/show/read results so the bot stays lean.

import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { classifyPrompt, stripOrcaContext } from "./scode-effort.mjs";

export const WORKER_AGENT = "pi";
export const WORKER_MODEL = "opencode-go/deepseek-v4.1-flash";
export const WORKER_TIERS = ["small", "normal", "hard", "heavy"];

export function resolveOrcaCli(env = process.env, exists = existsSync, home = os.homedir()) {
	const explicit = String(env?.ORCA_CLI_COMMAND ?? "").trim();
	if (explicit) return explicit;
	const base = String((env?.HOME ?? home) || "");
	const shim = path.join(base, ".config", "orca", "linux-orca-cli-shim", "orca");
	if (exists(shim)) return shim;
	return "orca";
}

/**
 * Detect Orca context. `inOrca` is any Orca-managed session; `botChat` marks
 * bot/coordinator chats where worker delegation tools are appropriate.
 */
export function detectOrcaEnvironment(env = process.env) {
	const cli = resolveOrcaCli(env);
	const inOrca = !!(
		String(env?.ORCA_CLI_COMMAND ?? "").trim() ||
		env?.ORCA_STRUCTURED_SESSION === "1" ||
		env?.ORCA_CHAT_SCRATCH_DIR ||
		env?.ORCA_BOT_TOOLS_TOKEN ||
		env?.ORCA_PI_BOT_TOOLS ||
		env?.ORCA_AGENT_SESSION_ID
	);
	const botChat = !!(
		env?.ORCA_BOT_TOOLS_TOKEN ||
		env?.ORCA_PI_BOT_TOOLS ||
		env?.ORCA_CHAT_SCRATCH_DIR ||
		env?.ORCA_BOT_NAME ||
		env?.SCODE_ORCA === "1"
	);
	return { inOrca, botChat, cli, botName: String(env?.ORCA_BOT_NAME ?? "").trim() || null };
}

export function classifyWorkerTier(input = {}) {
	const explicit = String(input.tier ?? "").trim().toLowerCase();
	if (WORKER_TIERS.includes(explicit)) {
		const effort = explicit === "hard" || explicit === "heavy" ? "high" : "low";
		return { tier: explicit, effort, ultra: effort === "high", reason: "explicit-tier" };
	}
	const text = stripOrcaContext([input.title, input.task, input.ownerWords].filter(Boolean).join("\n")).trim();
	if (!text) return { tier: "normal", effort: "low", ultra: false, reason: "empty-task" };
	const cls = classifyPrompt(text, { lastLevel: "high" });
	const hard = cls.tier === "hard" || cls.tier === "heavy";
	return {
		tier: cls.tier,
		effort: hard ? "high" : "low",
		ultra: hard,
		reason: cls.reason,
	};
}

export function validateWorkerBriefInput(input = {}) {
	const errors = [];
	const title = String(input.title ?? "").trim();
	const task = String(input.task ?? "").trim();
	if (!title) errors.push("title is required");
	if (title.length > 200) errors.push("title is too long (max 200 chars)");
	if (!task) errors.push("task is required");
	if (task.length > 5000) errors.push("task is too long (max 5000 chars); split into a narrower worker task");
	if (input.sensitive === true && !String(input.approval ?? "").trim()) {
		errors.push("sensitive task requires the owner's explicit approval quote in approval; do not start without it");
	}
	return { ok: errors.length === 0, errors };
}

function toList(value) {
	if (Array.isArray(value)) return value.map((v) => String(v ?? "").trim()).filter(Boolean);
	return String(value ?? "")
		.split(/\r?\n/)
		.map((v) => v.replace(/^\s*[-*•]\s*/, "").trim())
		.filter(Boolean);
}

function bullets(items) {
	return items.map((item) => `- ${item}`).join("\n");
}

const DEFAULT_SKILLS = ["dependency-impact", "scope-guard", "request-efficiency", "requirements-gate", "harness-routing"];

function selectWorkerSkills(input) {
	const explicit = toList(input.skills);
	if (explicit.length > 0) return explicit;
	const skills = [...DEFAULT_SKILLS];
	const taskText = `${input.title ?? ""}\n${input.task ?? ""}`;
	if (/\b(ui|ux|css|html|layout|panel|button|page|style|visual|render|screenshot|telegram|channel post|message format)\b|(رابط|پنل|دکمه|ظاهر|استایل|پیام|پست)/i.test(taskText)) {
		skills.push("ui-visual-quality");
	}
	if (/\b(design|redesign|ui-ux|layout|dashboard|landing)\b|(طراحی|بازطراحی)/i.test(taskText)) skills.push("ui-ux-pro-max");
	return skills;
}

export function buildWorkerBrief(input = {}) {
	const title = String(input.title ?? "").trim();
	const task = String(input.task ?? "").trim();
	const tierInfo = classifyWorkerTier(input);
	const ownerWords = String(input.ownerWords ?? "").trim();
	const allowed = toList(input.allowedFiles);
	const nonGoals = toList(input.nonGoals);
	const invariants = toList(input.invariants);
	const checks = toList(input.checks);
	const deliverables = toList(input.deliverables);
	const stopConditions = toList(input.stopConditions);
	const sensitive = input.sensitive === true;
	const approval = String(input.approval ?? "").trim();
	const reportPath = String(input.reportPath ?? "").trim();
	const project = String(input.project ?? "").trim();
	const workspace = String(input.workspace ?? "").trim();
	const notes = String(input.notes ?? "").trim();

	const lines = [`# ${title}`, ""];
	if (ownerWords) {
		lines.push("## Owner words (verbatim — follow literally, do not widen)", `«${ownerWords}»`, "");
	}
	lines.push(
		"## Assignment (one coherent task — finish or stop and report)",
		task,
		"",
		"## Intent contract",
		`- Tier / Effort: ${tierInfo.tier} · \`--effort ${tierInfo.effort}\` · Ultra: ${tierInfo.ultra ? "auto ON" : "off"} — ${tierInfo.reason}`,
		`- Harness: SCode/Pi (\`pi\`, model \`${WORKER_MODEL}\`); do not switch harness.`,
	);
	if (project) lines.push(`- Project: ${project}`);
	if (workspace) lines.push(`- Workspace: ${workspace}`);
	lines.push(
		`- Allowed files/paths (scope lock): ${allowed.length ? "" : "only files strictly required for this task (list them in your report)"}`,
		...(allowed.length ? [bullets(allowed)] : []),
	);
	if (invariants.length) lines.push(`- Invariants (must keep):`, bullets(invariants));
	if (nonGoals.length) lines.push(`- Non-goals (do NOT change):`, bullets(nonGoals));
	if (input.goldenExample) lines.push(`- Golden example (expected numbers/behavior): ${String(input.goldenExample).trim()}`);
	lines.push(
		"- Stop and report (`decision: needs-approval`) if: a needed file is outside the allowed list, you hit a contradiction, context was compacted mid-task, or 2 attempts fail on the same error. Never widen scope yourself.",
		...(stopConditions.length ? [bullets(stopConditions)] : []),
	);
	if (reportPath) lines.push(`- Report path: ${reportPath}`);
	if (deliverables.length) lines.push("- Deliverables:", bullets(deliverables));
	if (notes) lines.push(`- Notes: ${notes}`);
	lines.push("");
	if (sensitive) {
		lines.push(
			"## Sensitive change: YES",
			`- Owner approval (verbatim): «${approval}»`,
			"- First do read-only preflight and record before values; make the minimal diff inside the exact approved scope; keep a rollback path; verify after values match expectation.",
			"- Never change pricing/payments/auth/schema/destructive state beyond the exact approval; stop and report on the first unexpected result or mismatch.",
			"",
		);
	}
	const skills = selectWorkerSkills(input);
	lines.push(
		"## Required skills (load before working)",
		bullets(skills.map((s) => `\`${s}\``)),
		"",
		"## Request budget and efficiency",
		"- Every tool round-trip is a paid request: batch 3–8 independent tool calls per turn; use Read/Edit tools (never shell read/edit loops or heredoc rewrites).",
		"- Locate with rg/scode_map first; read only hit files/lines; never re-read unchanged files or repeat a failing call; cap tool output (~300 lines / ~20k chars).",
		"- Verify once at the end with the smallest relevant check(s); never re-run passing checks, poll, or watch loops; spawn no extra workers/reviewers.",
		"- Stop with a concise handoff at ~40 requests or ~140k context, or after 2 failed attempts on the same error.",
		"",
		"## Done means (evidence required)",
		...(checks.length ? ["Run these acceptance checks after the last edit:", bullets(checks)] : []),
		"- Report back concisely: changed files, exact checks run with exit code + output excerpt, golden-example result, remaining risk/gap.",
		"- Never claim a check/test passed or verified unless it ran after your last edit and exited 0; report failures honestly as FAILED / UNVERIFIED.",
	);
	const brief = lines.join("\n").trim() + "\n";
	return brief.length > 9500 ? brief.slice(0, 9200) + "\n… [truncated: split the task into smaller briefs]\n" : brief;
}

function normalizeDispatchId(raw) {
	return String(raw ?? "").trim().replace(/^dispatch:/i, "");
}

export function buildWorkerStartArgs(input = {}) {
	const specPath = String(input.specPath ?? "").trim();
	if (!specPath) throw new Error("specPath is required");
	const effort = String(input.effort ?? "").trim().toLowerCase();
	if (effort !== "low" && effort !== "high") throw new Error("effort must be low or high (never max)");
	const worktree = String(input.worktree ?? "new-child").trim() || "new-child";
	const environment = String(input.environment ?? "local").trim() || "local";
	const repo = String(input.repo ?? "").trim();
	if ((worktree === "new-child" || worktree === "new-top-level") && !repo) {
		throw new Error("repo is required with a new child/top-level worktree");
	}
	const args = [
		"orchestration", "worker-start",
		"--environment", environment,
		"--worktree", worktree,
	];
	if (repo && (worktree === "new-child" || worktree === "new-top-level")) args.push("--repo", repo);
	args.push("--agent", WORKER_AGENT, "--model", WORKER_MODEL, "--effort", effort, "--spec-file", specPath);
	if (input.item !== undefined && input.item !== null && String(input.item).trim() !== "") args.push("--item", String(input.item));
	if (input.taskTitle) args.push("--task-title", String(input.taskTitle).trim());
	if (input.name) args.push("--name", String(input.name).trim());
	if (input.baseBranch) args.push("--base-branch", String(input.baseBranch).trim());
	if (input.displayName) args.push("--display-name", String(input.displayName).trim());
	if (input.parent) args.push("--parent", String(input.parent).trim());
	args.push("--json");
	return { args };
}

export function buildWorkerSendArgs(input = {}) {
	const dispatch = normalizeDispatchId(input.dispatch);
	const subject = String(input.subject ?? "").trim();
	const body = String(input.body ?? "").trim();
	if (!dispatch || !/^[A-Za-z0-9_.:-]+$/.test(dispatch)) throw new Error("valid dispatch id is required");
	if (!subject) throw new Error("subject is required");
	if (!body) throw new Error("body is required");
	if (body.length > 8000) throw new Error("body too long (max 8000 chars); summarize the correction");
	const args = ["orchestration", "send", "--to", `dispatch:${dispatch}`, "--subject", subject.slice(0, 200), "--body", body];
	if (input.item !== undefined && input.item !== null && String(input.item).trim() !== "") args.push("--item", String(input.item));
	if (input.interrupt === true) args.push("--interrupt");
	args.push("--json");
	return { args };
}

export function buildWorkerListArgs(input = {}) {
	const bot = String(input.bot ?? "").trim();
	const args = ["bot", "work", "list"];
	if (bot) args.push("--bot", bot);
	args.push("--json");
	return args;
}

export function buildWorkerShowArgs(dispatch) {
	const id = normalizeDispatchId(dispatch);
	if (!id) throw new Error("dispatch id is required");
	return ["orchestration", "worker-show", "--dispatch", id, "--json"];
}

export function buildWorkerReadArgs(dispatch, opts = {}) {
	const id = normalizeDispatchId(dispatch);
	if (!id) throw new Error("dispatch id is required");
	const limit = Math.max(1, Math.min(500, Number(opts.limit ?? 120) || 120));
	return ["orchestration", "worker-read", "--dispatch", id, "--source", String(opts.source || "auto"), "--limit", String(limit), "--json"];
}

export function parseOrcaJson(stdout) {
	const raw = String(stdout ?? "");
	const start = raw.indexOf("{");
	const end = raw.lastIndexOf("}");
	if (start < 0 || end <= start) return { ok: false, result: null, error: "invalid JSON output", code: "parse_error", raw: raw.slice(0, 300) };
	let parsed;
	try {
		parsed = JSON.parse(raw.slice(start, end + 1));
	} catch {
		return { ok: false, result: null, error: "invalid JSON output", code: "parse_error", raw: raw.slice(0, 300) };
	}
	if (parsed && typeof parsed === "object" && "ok" in parsed) {
		if (parsed.ok === true) return { ok: true, result: parsed.result ?? parsed, error: null, code: null };
		const err = parsed.error && typeof parsed.error === "object" ? parsed.error : {};
		return { ok: false, result: null, error: String(err.message || parsed.error || "orca command failed"), code: String(err.code || "orca_error") };
	}
	return { ok: true, result: parsed, error: null, code: null };
}

function errorText(parsed) {
	return `Orca error${parsed.code ? ` (${parsed.code})` : ""}: ${parsed.error || "command failed"}`;
}

function formatAge(ms) {
	const m = Math.max(0, Math.round(Number(ms || 0) / 60000));
	if (m < 60) return `${m}m`;
	const h = Math.round(m / 60);
	if (h < 48) return `${h}h`;
	return `${Math.round(h / 24)}d`;
}

function clip(text, n) {
	const s = String(text ?? "").replace(/\s+/g, " ").trim();
	return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

export function formatWorkerStart(stdoutOrPayload, opts = {}) {
	const parsed = typeof stdoutOrPayload === "string" ? parseOrcaJson(stdoutOrPayload) : (stdoutOrPayload?.ok !== undefined ? stdoutOrPayload : parseOrcaJson(JSON.stringify(stdoutOrPayload)));
	if (!parsed.ok) return { ok: false, text: errorText(parsed), parsed };
	const r = parsed.result || {};
	const dispatchId = r.dispatchId || r.dispatch || r.id || r.worker?.dispatchId || "";
	const taskId = r.taskId || r.task?.id || "";
	const workspace = r.workspace?.name || r.workspace || r.worktree || "";
	const lines = [`Started worker${dispatchId ? ` ${dispatchId}` : ""}${taskId ? ` (task ${taskId})` : ""}${workspace ? ` in ${clip(workspace, 80)}` : ""}`];
	if (opts.effort) lines.push(`effort=${opts.effort} tier=${opts.tier || ""}`);
	if (opts.specPath) lines.push(`spec=${opts.specPath}`);
	return { ok: true, text: lines.join("\n"), dispatchId, taskId, workspace, parsed };
}

export function formatWorkerSend(stdoutOrPayload, opts = {}) {
	const parsed = typeof stdoutOrPayload === "string" ? parseOrcaJson(stdoutOrPayload) : (stdoutOrPayload?.ok !== undefined ? stdoutOrPayload : parseOrcaJson(JSON.stringify(stdoutOrPayload)));
	if (!parsed.ok) return { ok: false, text: errorText(parsed), parsed };
	const r = parsed.result || {};
	const id = r.id || r.messageId || r.message?.id || "";
	const dispatch = normalizeDispatchId(opts.dispatch);
	return { ok: true, text: `Sent follow-up to dispatch:${dispatch}${id ? ` (message ${id})` : ""}${opts.interrupt ? " [interrupt]" : ""}`, messageId: id, parsed };
}

export function formatWorkerList(stdoutOrPayload, opts = {}) {
	const parsed = typeof stdoutOrPayload === "string" ? parseOrcaJson(stdoutOrPayload) : (stdoutOrPayload?.ok !== undefined ? stdoutOrPayload : parseOrcaJson(JSON.stringify(stdoutOrPayload)));
	if (!parsed.ok) return { ok: false, text: errorText(parsed), items: [], parsed };
	const rawItems = Array.isArray(parsed.result?.items) ? parsed.result.items : Array.isArray(parsed.result) ? parsed.result : [];
	const items = [...rawItems].sort((a, b) => Number(b?.startedAt || 0) - Number(a?.startedAt || 0));
	const limit = Math.max(1, Math.min(30, Number(opts.limit ?? 10) || 10));
	const shown = items.slice(0, limit);
	const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
	const counts = {};
	for (const it of rawItems) counts[it.state || "unknown"] = (counts[it.state || "unknown"] || 0) + 1;
	const summary = Object.entries(counts).map(([k, v]) => `${k}:${v}`).join(" ");
	const lines = shown.map((it) => {
		const id = it.dispatchId || it.id || "?";
		return `${id} | ${it.state || "?"} | ${it.agent || "?"} | ${clip(it.workspace || "", 36)} | ${formatAge(now - Number(it.startedAt || now))} | ${clip(it.title || "", 90)}`;
	});
	const header = `Workers: ${shown.length} shown of ${rawItems.length}${summary ? ` (${summary})` : ""}`;
	return { ok: true, text: [header, ...lines].join("\n"), items: shown, counts, total: rawItems.length, parsed };
}

export function formatWorkerShow(stdoutOrPayload) {
	const parsed = typeof stdoutOrPayload === "string" ? parseOrcaJson(stdoutOrPayload) : (stdoutOrPayload?.ok !== undefined ? stdoutOrPayload : parseOrcaJson(JSON.stringify(stdoutOrPayload)));
	if (!parsed.ok) return { ok: false, text: errorText(parsed), parsed };
	const r = parsed.result || {};
	const cfg = r.settings?.runtime || r.settings?.configured || {};
	const mustStop = r.observation?.agentWait;
	const lines = [
		`${r.dispatchId || "?"} | state=${r.state || "?"} | stage=${r.stage || "-"} | ${cfg.model || "?"}/${cfg.effort || "?"}`,
	];
	if (r.taskId) lines.push(`task=${r.taskId}${r.taskTitle ? ` (${clip(r.taskTitle, 80)})` : ""}`);
	if (r.workspace) lines.push(`workspace=${clip(typeof r.workspace === "string" ? r.workspace : JSON.stringify(r.workspace), 160)}`);
	if (r.waitingOnHuman && r.waitingOnHuman !== "none") lines.push(`waitingOnHuman=${r.waitingOnHuman}`);
	if (mustStop) lines.push(`waiting=${clip(typeof mustStop === "string" ? mustStop : JSON.stringify(mustStop), 120)}`);
	if (r.liveness) lines.push(`liveness=${r.liveness}${r.terminalState ? ` terminal=${r.terminalState}` : ""}`);
	return { ok: true, text: lines.join("\n"), parsed };
}

export function formatWorkerRead(stdoutOrPayload, opts = {}) {
	const parsed = typeof stdoutOrPayload === "string" ? parseOrcaJson(stdoutOrPayload) : (stdoutOrPayload?.ok !== undefined ? stdoutOrPayload : parseOrcaJson(JSON.stringify(stdoutOrPayload)));
	if (!parsed.ok) return { ok: false, text: errorText(parsed), parsed };
	const r = parsed.result || {};
	const messages = Array.isArray(r.transcript?.messages) ? r.transcript.messages : [];
	const texts = [];
	for (const m of messages) {
		if (m?.role !== "assistant") continue;
		const blocks = Array.isArray(m.blocks) ? m.blocks : Array.isArray(m.content) ? m.content : [];
		const text = blocks
			.filter((b) => b && b.type === "text" && typeof b.text === "string")
			.map((b) => b.text.trim())
			.filter(Boolean)
			.join("\n");
		if (text) texts.push(text);
	}
	const maxChars = Math.max(300, Number(opts.maxChars ?? 4000) || 4000);
	let body = texts.slice(-3).join("\n---\n");
	if (!body) body = clip(JSON.stringify(r.transcript ?? r), 600);
	if (body.length > maxChars) body = "…" + body.slice(-(maxChars - 1));
	const header = `Worker ${r.dispatchId || "?"} read: ${messages.length} message(s), ${texts.length} assistant text(s)`;
	return { ok: true, text: `${header}\n${body}`, parsed };
}
