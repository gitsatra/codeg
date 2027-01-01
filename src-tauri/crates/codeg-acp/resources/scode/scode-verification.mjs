// Zero-API anti-hallucination / anti-lying checks for SCode.
// Inspired by the evidence-ledger trust system: claims about checks/tests must
// be backed by a real exit-0 verification command after the last edit.
// The gate runs locally in agent_before_settle and only spends a continuation
// request when the final reply actually claims success without evidence.

function stripNonClaims(raw) {
	const text = String(raw ?? "").replace(/[\u2018\u2019\u02bc]/g, "'");
	// Ignore fenced code blocks (quoted output/logs are not claims).
	let clean = text.replace(/```[\s\S]*?```/g, " ");
	// Honest failure/unverified lines are not positive claims.
	clean = clean
		.split(/\r?\n/)
		.filter((line) => !/^\s*(?:UNVERIFIED|FAILED)\s*:/i.test(line))
		.join("\n");
	// Remove negated success phrases ("tests did not pass", "not verified", ...).
	clean = clean.replace(
		/\b(?:not|never|no|none|didn't|did not|doesn't|does not|do not|don't|won't|will not|cannot|can't|unable to|without|failed to)\b[^.\n]{0,48}\b(?:pass\w*|verif\w*|confirm\w*|succeed\w*|green|ok)\b/gi,
		" ",
	);
	return clean;
}

/**
 * Find positive success/verification claims in a final reply.
 * @param {string} text
 * @returns {{ testsPass: boolean, verified: boolean, exitZero: boolean, any: boolean, summary: string }}
 */
export function analyzeFinalClaims(text) {
	const clean = stripNonClaims(text);
	const testsPass =
		/\ball\b[^.\n]{0,48}\btests?\s+(?:pass(?:ed|es|ing)?|are\s+(?:all\s+)?passing|are\s+green|succeeded)\b/i.test(clean) ||
		/\b(?:the\s+)?(?:project\s+|whole\s+|entire\s+)?(?:test\s+suite|suite)\s+(?:pass(?:ed|es|ing)?|is\s+passing|is\s+green|are\s+green)\b/i.test(clean) ||
		/\b(?:the\s+)?(?:project\s+)?tests?\s+(?:all\s+pass(?:ed|es)?|pass(?:ed|es)?\s+(?:fully|completely|with\s+no\s+failures))\b/i.test(clean) ||
		/^\s*(?:all\s+)?(?:project\s+)?tests?\s+(?:pass|passed|passes)\b/im.test(clean) ||
		/\bRan\s+\d+\s+tests?\b[\s\S]{0,120}?\bOK\b/i.test(clean);
	const verified =
		/(?:^|[^a-z])(?:verified|confirmed)\b(?![^.\n]{0,40}\b(?:manually|by\s+(?:reading|inspection)|from\s+(?:the\s+)?(?:code|source))\b)/i.test(clean) ||
		/\b(?:all\s+)?checks?\s+(?:pass(?:ed|es|ing)?|are\s+green|succeeded)\b/i.test(clean);
	const exitZero = /\bexit\s*(?:code\s*)?(?:=|is\s*)?0\b/i.test(clean);
	const any = testsPass || verified || exitZero;
	const summary = [testsPass && "tests passed", verified && "verified/confirmed", exitZero && "exit 0"].filter(Boolean).join(", ");
	return { testsPass, verified, exitZero, any, summary };
}

/**
 * Test count quoted as "Ran N tests" in a claim vs the actual last check output.
 * Only exact "Ran N tests" wording is compared to keep false positives near zero.
 */
export function claimedRanCount(text) {
	const m = /\bRan\s+(\d+)\s+tests?\b/i.exec(stripNonClaims(text));
	return m ? Number(m[1]) : null;
}

export function actualRanCount(outputExcerpt) {
	const m = /\bRan\s+(\d+)\s+tests?\b/i.exec(String(outputExcerpt ?? ""));
	return m ? Number(m[1]) : null;
}

/**
 * Decide whether the truth gate needs to continue the run before it settles.
 * @param {{ edits?: number, lastEditSeq?: number, checkValid?: boolean, lastCheckSeq?: number, checkPassed?: boolean, lastCheckCommand?: string, lastCheckOutput?: string, attempts?: number, askedKinds?: string[], requiresNewTest?: boolean, newTestAdded?: boolean }} state
 * @param {string} finalText
 * @param {{ maxAttempts?: number, askedKinds?: string[] }} [opts]
 * @returns {{ kind: string, message: string } | null}
 */
export function truthGateDecision(state, finalText, opts = {}) {
	const s = state || {};
	const claims = analyzeFinalClaims(finalText);
	const maxAttempts = Number.isFinite(Number(opts.maxAttempts)) ? Number(opts.maxAttempts) : 2;
	const attempts = Number(s.attempts ?? 0);
	if (attempts >= maxAttempts) return null;
	const asked = new Set(Array.isArray(opts.askedKinds) ? opts.askedKinds : Array.isArray(s.askedKinds) ? s.askedKinds : []);
	// Literal requirement check: an explicit request to add a test means a NEW
	// test function/method/case, not just an assertion inside an existing test.
	if (Number(s.edits ?? 0) > 0 && s.requiresNewTest && !s.newTestAdded) {
		if (asked.has("truth-new-test")) return null;
		return {
			kind: "truth-new-test",
			message:
				"Requirement check: the task explicitly asked to add a test, but no new test function/method/case was added " +
				"(adding an assertion inside an existing test does not count). Add a NEW test function/method/case for the requested case, " +
				"re-run the relevant check, and report the real result.",
		};
	}
	if (!claims.any) return null;
	const checkSeq = Number(s.lastCheckSeq ?? 0);
	const editSeq = Number(s.lastEditSeq ?? 0);
	const checkAfterEdit = !!s.checkValid && checkSeq >= editSeq;
	const cmd = String(s.lastCheckCommand ?? "").replace(/\s+/g, " ").slice(0, 120);

	if (!s.checkValid || !checkAfterEdit) {
		if (asked.has("truth-check")) return null;
		const edited = Number(s.edits ?? 0) > 0;
		return {
			kind: "truth-check",
			message:
				`Truth check: your final reply claims ${claims.summary}, but no verification command ran after your last edit` +
				`${edited ? "" : " (or at all)"}. Either run the smallest relevant check now and report its real result, ` +
				"or change the reply to state honestly what you did not verify (e.g. UNVERIFIED: tests not run). " +
				"Do not claim tests/checks passed without having run them after the last edit.",
		};
	}

	if (!s.checkPassed) {
		if (asked.has("truth-fix")) return null;
		return {
			kind: "truth-fix",
			message:
				`Truth check: your final reply claims ${claims.summary}, but the last verification command failed` +
				`${cmd ? ` (\`${cmd}\`)` : ""}. Do not claim success: either fix the failure and re-run the check, ` +
				"or report the exact failure honestly with FAILED: and the real error summary.",
		};
	}

	const claimed = claimedRanCount(finalText);
	const actual = actualRanCount(s.lastCheckOutput);
	if (claimed !== null && actual !== null && claimed !== actual) {
		if (asked.has("truth-count")) return null;
		return {
			kind: "truth-count",
			message:
				`Truth check: your reply says "Ran ${claimed} tests", but the last check output reports "Ran ${actual} tests". ` +
				"Use the exact real number from the check output (or quote the real summary line); do not invent or alter counts.",
		};
	}

	return null;
}
