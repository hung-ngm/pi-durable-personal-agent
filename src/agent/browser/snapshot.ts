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

const indent = (line: string) => line.length - line.trimStart().length;
const role = (line: string) => /^\s*- ([a-z]+)/.exec(line)?.[1];
const structure = (line: string) => line.replace(/"(?:[^"\\]|\\.)*"/g, "").split(": ", 1)[0] ?? "";
const hasRef = (line: string) => /\[ref=(?:f\d+)?e\d+\]/.test(structure(line));

export function limitDepth(snapshot: string, depth: number): string {
	const lines = snapshot.split("\n").filter((line) => line.trim() !== "");
	let base = Number.POSITIVE_INFINITY;
	for (const line of lines) base = Math.min(base, indent(line));
	return lines.filter((line) => (indent(line) - base) / 2 < depth).join("\n");
}

export function interactive(snapshot: string): string {
	return snapshot
		.split("\n")
		.filter((line) => hasRef(line) && INTERACTIVE_ROLES.has(role(line) ?? ""))
		.map((line) => line.trim())
		.join("\n");
}
