// Prompt-size optimizations for SCode (local, zero API cost).
// The Pi system prompt includes full descriptions for every globally installed
// skill (~3k tokens) plus harness docs. SCode keeps a compact, deterministic
// skills index (name + short description + path) so the model can still load
// any SKILL.md on demand while paying far fewer prompt tokens each session.
// Deterministic output keeps the prompt-cache prefix stable across turns.

function decodeEntities(s) {
	return String(s ?? "")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&#39;/g, "'")
		.replace(/&amp;/g, "&");
}

function oneLine(s, max) {
	const clean = decodeEntities(s).replace(/\s+/g, " ").trim();
	if (clean.length <= max) return clean;
	const cut = clean.slice(0, max - 1);
	const sp = cut.lastIndexOf(" ");
	return `${(sp > max * 0.55 ? cut.slice(0, sp) : cut).trimEnd()}…`;
}

/** Extract and compact a Pi `<skills>...</skills>` section. */
export function compactSkills(prompt, { maxDesc = 50 } = {}) {
	const raw = String(prompt ?? "");
	const start = raw.indexOf("<skills>");
	if (start < 0) return raw;
	const end = raw.indexOf("</skills>", start);
	if (end < 0) return raw;
	const block = raw.slice(start, end + "</skills>".length);
	const re = /<skill>\s*<name>([\s\S]*?)<\/name>\s*<description>([\s\S]*?)<\/description>\s*<location>([\s\S]*?)<\/location>\s*<\/skill>/g;
	const items = [];
	let m;
	while ((m = re.exec(block))) {
		const name = decodeEntities(m[1]).replace(/\s+/g, " ").trim();
		const description = oneLine(m[2], maxDesc);
		const location = decodeEntities(m[3]).replace(/\s+/g, " ").trim();
		if (name && location) items.push(`- ${name}: ${description} (${location})`);
	}
	if (items.length === 0) return raw;
	const compact = `<skills>\nLoad a skill with read when its name/description matches the task (location is the SKILL.md path).\n${items.join("\n")}\n</skills>`;
	return raw.slice(0, start) + compact + raw.slice(end + "</skills>".length);
}

/** Compact the static Pi documentation block (only needed for harness questions). */
export function compactDocs(prompt) {
	const raw = String(prompt ?? "");
	const start = raw.indexOf("<docs>");
	if (start < 0) return raw;
	const end = raw.indexOf("</docs>", start);
	if (end < 0) return raw;
	const block = raw.slice(start, end + "</docs>".length);
	const paths = [...block.matchAll(/(?:Main documentation|Additional docs|Examples):\s*([^\s<]+)/g)].map((x) => x[1]);
	if (paths.length < 3 || block.length < 500) return raw;
	const compact =
		`<docs>\nPi harness docs (read only when the user asks about Pi itself, its SDK, extensions, themes, skills, or TUI): ` +
		`readme=${paths[0]}, docs=${paths[1]}, examples=${paths[2]}.\n</docs>`;
	return raw.slice(0, start) + compact + raw.slice(end + "</docs>".length);
}

/** Apply all SCode prompt-size reductions; returns the input unchanged if nothing matches. */
export function compactSystemPrompt(prompt) {
	let out = String(prompt ?? "");
	out = compactSkills(out);
	out = compactDocs(out);
	return out;
}
