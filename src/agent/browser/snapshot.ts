export const REF_PATTERN = /^(?:f\d+)?e\d+$/;

const INTERACTIVE_ROLES = new Set([
	"alert",
	"alertdialog",
	"button",
	"checkbox",
	"combobox",
	"dialog",
	"heading",
	"link",
	"listbox",
	"menuitem",
	"menuitemcheckbox",
	"menuitemradio",
	"option",
	"radio",
	"searchbox",
	"slider",
	"spinbutton",
	"switch",
	"tab",
	"textbox",
	"treeitem",
]);

const STOP_WORDS = new Set(["the", "an", "of", "to", "for", "on", "in", "and", "or", "with", "that", "this"]);

const indent = (line: string) => line.length - line.trimStart().length;
const role = (line: string) => /^\s*- ([a-z]+)/.exec(line)?.[1];
const hasRef = (line: string) => /\[ref=(?:f\d+)?e\d+\]/.test(line);

export function subtree(snapshot: string, ref: string): string | undefined {
	const lines = snapshot.split("\n");
	const start = lines.findIndex((line) => line.includes(`[ref=${ref}]`));
	const first = lines[start];
	if (first === undefined) return undefined;
	const base = indent(first);
	const end = lines.findIndex((line, index) => index > start && line.trim() !== "" && indent(line) <= base);
	return lines
		.slice(start, end === -1 ? undefined : end)
		.map((line) => line.slice(base))
		.join("\n");
}

export function limitDepth(snapshot: string, depth: number): string {
	const lines = snapshot.split("\n").filter((line) => line.trim() !== "");
	const base = Math.min(...lines.map(indent));
	return lines.filter((line) => (indent(line) - base) / 2 < depth).join("\n");
}

export function interactive(snapshot: string): string {
	return snapshot
		.split("\n")
		.filter((line) => hasRef(line) && INTERACTIVE_ROLES.has(role(line) ?? ""))
		.map((line) => line.trim())
		.join("\n");
}

export function findInSnapshot(snapshot: string, query: string, limit = 20): string[] {
	const words = query
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter((word) => word.length > 1 && !STOP_WORDS.has(word));
	if (words.length === 0) return [];
	return snapshot
		.split("\n")
		.filter(hasRef)
		.map((line, order) => {
			const lower = line.toLowerCase();
			const score =
				words.filter((word) => lower.includes(word)).length +
				(INTERACTIVE_ROLES.has(role(line) ?? "") ? 0.5 : 0);
			return { line: line.trim(), score, matched: words.some((word) => lower.includes(word)), order };
		})
		.filter((candidate) => candidate.matched)
		.sort((a, b) => b.score - a.score || a.order - b.order)
		.slice(0, limit)
		.map((candidate) => candidate.line);
}
