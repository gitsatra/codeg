// SCode adaptive effort + Ultra classifier ("AI middle").
// Deterministic, zero network/token cost. Maps a prompt to a task tier:
//   small / normal -> low effort, Ultra off
//   hard / heavy   -> high effort, Ultra recommended (auto-enabled on first prompt)
// max is never selected automatically (owner-only switch lives in extension state).

const HEAVY_PATTERNS = [
	/\b(architect\w*|redesign|rewrite|migrat\w*|schema|database|db\b|sql\b|security|auth\w*|login|permission\w*|payment\w*|billing|checkout|race condition|concurren\w*|deadlock|incident|production|prod\b|performance|optimi[sz]\w*|benchmark|profil\w*|memory leak|distributed|vulnerab\w*|encrypt\w*|deploy\w*|rollback|root cause|multi[- ]file|across files|end[- ]to[- ]end|full plan|detailed plan|thorough|deep review|complex|tricky|entire (project|repo|codebase)|whole (project|repo|codebase)|all files|every file|investigat\w*|research\w*|compare .* options)\b/i,
	/(معماری|طراحی|بازطراحی|ریفکتور|بازنویسی|مهاجرت|دیتابیس|پایگاه داده|امنیت|احراز هویت|ورود|پرداخت|صورتحساب|همزمانی|رخداد|پروداکشن|کارایی|بهینه\s*سازی|بنچمارک|حافظه|ریشه\s*یابی|چند فایل|چندین فایل|پلن کامل|نقشه راه|جامع|عمیق|پیچیده|سخت|کل پروژه|همه\s*(فایل|بخش|پروژه)|بررسی کامل|بازبینی کامل|تحلیل کامل|طراحی کن|معماری کن)/i,
];

const HARD_PATTERNS = [
	// English: real multi-step work, debugging, review, tests, verification...
	/\b(refactor|debug\w*|regression|fix .*bug|fix .*issue|implement .*feature|add .*support|write .*tests?|test suite|prove|verify|edge cases?|careful\w*|deep dive|full fix|complete .*feature)\b/i,
	// Persian: common hard-task cues
	/(دیباگ|باگ|خطا|ارور|رگرسیون|تست\s*کامل|تست\s*ها|ریسک|مشکل|پیاده\s*سازی|اضافه کن|قابلیت|ویژگی جدید|بررسی کن|بازبینی کن|تحلیل کن|پیشنهاد بده|کامل|دقیق)/i,
];

const EASY_PATTERNS = [
	/^(hi|hello|hey|thanks|thank you|salam|سلام|درود|ممنون|مرسی|خداحافظ)[\s!.،,]*$/i,
	/\b(translate|translation|summari[sz]e|paraphrase|rephrase|typo|what does .* (do|return|mean)|what is the (name|path|purpose)|list (the )?(files|modules|commands)|show me .*(path|status)|in (one|a) (short )?(sentence|line|paragraph)|briefly explain|explain briefly|explain in one)\b/i,
	/(ترجمه|خلاصه|توضیح کوتاه|توضیح بده|در یک خط|توی یک خط|یک خطی|یک جمله|به طور خلاصه|فقط بگو|چیست|چیه|چه کار می\s*کند|چه کاری انجام می\s*دهد|نام فایل|لیست|وضعیت|غلط املایی|اصلاح املایی|تغییر نام)/i,
];

const CONTINUATION_RE = /^(continue|go on|keep going|proceed|ok(ay)?|yes|do it|next|same|ادامه|ادامه بده|خب|باشه|بکن|انجام بده|بعدی)[\s!.،,]*$/i;

// Verbs that imply changing code or doing real work; conservative default is normal
// (low effort) unless hard/heavy cues above matched.
const EDIT_VERBS_RE = /\b(fix|implement|write|edit|create|build|update|change|remove|delete|add|refactor|rewrite|install|configure|migrate|deploy|debug|test|run|execute)\b|(اصلاح|درست|بنویس|بساز|اضافه|تغییر بده|پاک کن|حذف کن|اجرا کن|تست کن|پیاده)/i;

const TIERS = new Set(["small", "normal", "hard", "heavy"]);

function inherited(opts) {
	const lastLevel = opts.lastLevel === "low" || opts.lastLevel === "high" ? opts.lastLevel : null;
	const lastTier = TIERS.has(opts.lastTier) ? opts.lastTier : null;
	const level = lastLevel ?? "high";
	const tier = lastTier ?? (level === "low" ? "normal" : "hard");
	return { level, tier, ultra: tier === "hard" || tier === "heavy" };
}

/**
 * @param {string} text - user's prompt
 * @param {{ lastLevel?: "low"|"high"|null, lastTier?: "small"|"normal"|"hard"|"heavy"|null, hasImages?: boolean }} [opts]
 * @returns {{ level: "low"|"high", tier: "small"|"normal"|"hard"|"heavy", ultra: boolean, reason: string }}
 */
export function classifyPrompt(text, opts = {}) {
	const raw = String(text ?? "").trim();
	if (!raw) return { ...inherited(opts), reason: "empty-prompt-inherit" };

	// Follow-up/continuation: do not flap effort or tier in the middle of a task.
	if (raw.length <= 32 && CONTINUATION_RE.test(raw)) {
		return { ...inherited(opts), reason: "follow-up-inherit" };
	}

	// Heavy cues: architecture, security, data, production, very broad scope.
	for (const re of HEAVY_PATTERNS) {
		if (re.test(raw)) {
			return { level: "high", tier: "heavy", ultra: true, reason: "heavy-signal" };
		}
	}
	if (raw.length > 1500) {
		return { level: "high", tier: "heavy", ultra: true, reason: "very-long-or-large" };
	}

	// Hard cues: real multi-step coding/debugging/review work.
	for (const re of HARD_PATTERNS) {
		if (re.test(raw)) {
			return { level: "high", tier: "hard", ultra: true, reason: "hard-signal" };
		}
	}
	if (raw.length > 500) {
		return { level: "high", tier: "hard", ultra: true, reason: "long-or-complex" };
	}

	// Explicit simple question/explanation/translation/summary.
	if (raw.length <= 300) {
		let easy = false;
		for (const re of EASY_PATTERNS) {
			if (re.test(raw)) { easy = true; break; }
		}
		if (!easy && raw.length <= 160 && /[?؟]\s*$/.test(raw) && !EDIT_VERBS_RE.test(raw)) {
			easy = true;
		}
		if (easy) {
			if (opts.hasImages) {
				return { level: "high", tier: "normal", ultra: false, reason: "image-reasoning" };
			}
			if (EDIT_VERBS_RE.test(raw) && !/(typo|rename|ترجمه|خلاصه|توضیح|فقط|یک خط|اصلاح املایی)/i.test(raw)) {
				return { level: "low", tier: "normal", ultra: false, reason: "edit-normal" };
			}
			return { level: "low", tier: "small", ultra: false, reason: "easy-signal" };
		}
	}

	// Short pure question in Persian/English without hard cues.
	if (raw.length <= 100 && /[?؟]/.test(raw) && !EDIT_VERBS_RE.test(raw)) {
		if (opts.hasImages) return { level: "high", tier: "normal", ultra: false, reason: "image-reasoning" };
		return { level: "low", tier: "small", ultra: false, reason: "short-question" };
	}

	// Ordinary single-step work: normal -> low effort, Ultra off (owner policy).
	if (raw.length <= 300) {
		return { level: "low", tier: "normal", ultra: false, reason: "normal-work" };
	}
	// Longer prose without hard cues still runs high to stay safe.
	return { level: "high", tier: "hard", ultra: true, reason: "default-safe" };
}

/**
 * Auto-Ultra decision for a classified prompt. Hard/heavy tasks enable Ultra on
 * first sight; an explicit owner `/scode-ultra off` suppresses auto-enable.
 * @param {{ tier?: string, ultra?: boolean } | null | undefined} classification
 * @param {{ enabled?: boolean, autoSuppressed?: boolean }} [state]
 */
export function decideAutoUltra(classification, state = {}) {
	if (!classification) return { enable: false, reason: "no-prompt" };
	if (state.enabled) return { enable: false, reason: "already-on" };
	if (state.autoSuppressed) return { enable: false, reason: "owner-off" };
	const hard = classification.tier === "hard" || classification.tier === "heavy" || classification.ultra === true;
	if (hard) return { enable: true, reason: `auto-${classification.tier || "hard"}` };
	return { enable: false, reason: "not-hard" };
}

/**
 * Strip Orca bot context blocks (`[Orca: ...] <<< ... >>>`) that Orca prepends
 * to a chat message so effort/plan classification only sees the owner's text.
 * Without this, a tiny message in a busy bot chat is classified from other
 * chats' titles and work items (heavy/full plan on every turn).
 */
export function stripOrcaContext(text) {
	const raw = String(text ?? "");
	if (!raw.includes("[Orca:")) return raw;
	let out = raw.replace(/\[Orca:[^\n]*\n?<<<[\s\S]*?>>>\s*/g, "");
	out = out.replace(/^\s*(?:\[Orca:[^\n]*\]\s*\n?)+/, "");
	if (out.trim() === raw.trim()) return raw;
	return out.trim();
}

/**
 * Choose which optional SCode tools should be declared to the model for a task.
 * Trivial chat keeps the lean Pi tool set; read-only locates get only scode_map;
 * planned/hard/heavy work gets the checklist/helper tools. This keeps the fixed
 * prompt/schema cost below the heavier harnesses on simple turns without giving
 * up SCode's quality tools where they matter.
 */
export function selectScodeTools({ tier = "normal", planMode = "none", ultra = false, prompt = "", lean = false, orca = false } = {}) {
	const t = String(tier || "normal");
	const heavy = t === "hard" || t === "heavy";
	const planActive = !!planMode && planMode !== "none";
	const ultraOn = !!ultra || heavy;
	const p = String(prompt || "");
	const memoryCue = /\b(scode_memory|memory|remember|save\b[^\n]*\bfact|persist\w*\s+fact)\b|(حافظه|ذخیره|یادت\s+باشه)/i.test(p);
	const agentCue = /\b(scode_agent|subagent|delegate|scout|independent review|fresh[- ]context)\b|(عامل|ساب‌ایجنت|بازبینی مستقل)/i.test(p);
	const broadCue = /\b(codebase|repository|project\s+structure|explore|across\s+(?:the\s+)?(?:repo|project|files)|scan|whole\s+project|locate\s+across)\b|(کل\s+پروژه|ساختار\s+پروژه|سراسر)/i.test(p);
	return {
		// scode_map is a large tool schema; use it for full plans or explicit
		// broad-search requests. Routine fix/plan-mini tasks use Pi's lean
		// read/bash/edit/write tools (plus scode_todo) and stay near Pi cost.
		scode_map: planMode === "full" || broadCue,
		scode_memory: memoryCue || planMode === "full",
		scode_todo: planActive || (!lean && (heavy || ultraOn)),
		scode_agent: agentCue || planMode === "full",
		// Orca coordinator tool: only in bot chats (or explicit override), never in plain sessions/workers.
		scode_worker: !!orca,
	};
}

/** Parse `/scode-effort` arguments into an action. */
export function parseEffortCommand(args) {
	const a = String(args ?? "").trim().toLowerCase();
	if (!a || a === "status") return { action: "status" };
	if (["auto", "low", "high", "max"].includes(a)) return { action: "set", mode: a };
	return { action: "usage" };
}
