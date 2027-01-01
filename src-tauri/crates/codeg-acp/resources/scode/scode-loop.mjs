/**
 * Loop guard for SCode: there is no turn cap. A request may run as many turns as
 * it needs, but an exact tool call that keeps returning the same output without
 * progress (a stuck loop) is blocked once so the model must change approach.
 */
import { createHash } from "node:crypto";

/** True when the owner explicitly asked for repeated / looped / polling work. */
export function detectRepeatIntent(text) {
	const s = String(text ?? "").toLowerCase();
	if (!s.trim()) return false;
	if (/\b(?:repeat|loop|retry|re-?run|poll|every\s+\d|until|keep\s+(?:trying|polling|checking|running|waiting)|for\s+\d+\s+(?:times|iterations)|n\s+times|\d+\s*(?:x|times))\b/.test(s)) return true;
	return /(?:تکرار|دوباره|تا\s+اینکه|تا\s+وقتی|هر\s+[0-9۰-۹]|حلقه|چند\s+بار)/.test(s);
}

/** A destructive shell command: repeated execution must still be stopped. */
export function isDestructiveBash(command) {
	const c = String(command ?? "").trim().toLowerCase();
	if (!c) return false;
	return /(?:^|[;&|]\s*)(?:(?:sudo\s+)?(?:rm\s+-[a-z]*(?:r|f)[a-z]*|mkfs\.|dd\s+if=|shutdown\b|reboot\b|poweroff\b|git\s+(?:reset\s+--hard|clean\s+-[a-z]*f)|truncate\s+-s\s*0)|drop\s+(?:table|database)\b)/.test(c);
}

export function createLoopTracker(limit = 4) {
	const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
	const seen = new Map();
	const blocked = new Set();
	const textHash = (text) => createHash("sha1").update(String(text ?? "")).digest("hex");

	return {
		get limit() {
			return max;
		},
		get size() {
			return seen.size;
		},
		/** True once for a stuck key; clears its state so a later attempt can be tracked again. */
		check(key) {
			if (max <= 0 || !blocked.has(key)) return false;
			blocked.delete(key);
			seen.delete(key);
			return true;
		},
		/** Record a tool result. Returns how many identical results this exact call returned in a row. */
		observe(key, text, isError = false) {
			if (max <= 0 || isError) {
				seen.delete(key);
				blocked.delete(key);
				return { count: 0, looped: false };
			}
			const hash = textHash(text);
			const prev = seen.get(key);
			const count = prev && prev.hash === hash ? prev.count + 1 : 1;
			seen.set(key, { hash, count });
			if (count >= max) {
				blocked.add(key);
				return { count, looped: true };
			}
			if (seen.size > 500) {
				const first = seen.keys().next().value;
				if (first !== undefined) seen.delete(first);
			}
			return { count, looped: false };
		},
		reset() {
			seen.clear();
			blocked.clear();
		},
	};
}
