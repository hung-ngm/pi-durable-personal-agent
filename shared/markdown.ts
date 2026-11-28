export class Href {
	readonly #url: string;

	private constructor(url: string) {
		this.#url = url;
	}

	get url(): string {
		return this.#url;
	}

	get local(): boolean {
		return this.#url.startsWith("/");
	}

	static parse(raw: string): Href | null {
		const artifact = ARTIFACT_PATH.exec(raw)?.[1];
		if (artifact !== undefined) return new Href(artifactUrl(artifact));
		let url: URL;
		try {
			url = new URL(raw);
		} catch {
			return null;
		}
		return url.protocol === "https:" || url.protocol === "http:" ? new Href(url.href) : null;
	}
}

export const artifactUrl = (id: string) => `/api/artifacts/${id}`;

export function safeHref(raw: string): Href | null {
	return Href.parse(raw);
}

export type Inline =
	| { type: "text"; text: string }
	| { type: "strong" | "em"; content: Inline[] }
	| { type: "code"; text: string }
	| { type: "link"; href: Href; content: Inline[] }
	| { type: "image"; artifact: string; alt: string }
	| { type: "break" };

export type Align = "left" | "center" | "right" | null;

export type Block =
	| { type: "paragraph"; content: Inline[] }
	| { type: "heading"; level: 1 | 2 | 3; content: Inline[] }
	| { type: "list"; ordered: boolean; start: number; items: Block[][] }
	| { type: "code"; lang: string; text: string }
	| { type: "table"; align: Align[]; head: Inline[][]; rows: Inline[][][] }
	| { type: "rule" };

const ARTIFACT_PATH = /^\/artifacts\/([A-Za-z0-9]{1,64})$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/;
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const MARKER = /^( {0,12})([-*+]|\d{1,9}[.)])( +|$)/;
const TABLE_RULE = /^ *\|? *:?-+:? *(\| *:?-+:? *)*\|? *$/;

type Span = { block: Block; source: string };

export function parse(source: string): Block[] {
	return spans(lines(source)).map((span) => span.block);
}

export function splitBlocks(source: string): string[] {
	return spans(lines(source)).map((span) => span.source);
}

function lines(source: string): string[] {
	return source.replace(/\r\n?/g, "\n").split("\n");
}

function isTableStart(rows: string[], at: number): boolean {
	const next = rows[at + 1] ?? "";
	return (rows[at] ?? "").includes("|") && next.includes("|") && TABLE_RULE.test(next);
}

function startsBlock(rows: string[], at: number): boolean {
	const line = rows[at] ?? "";
	return (
		FENCE.test(line) || HEADING.test(line) || RULE.test(line) || MARKER.test(line) || isTableStart(rows, at)
	);
}

function spans(rows: string[]): Span[] {
	const out: Span[] = [];
	let at = 0;
	while (at < rows.length) {
		const line = rows[at] ?? "";
		if (line.trim() === "") {
			at += 1;
			continue;
		}
		const from = at;
		const block = readBlock(rows, at, line);
		at = block.next;
		out.push({ block: block.block, source: rows.slice(from, at).join("\n") });
	}
	return out;
}

function readBlock(rows: string[], at: number, line: string): { block: Block; next: number } {
	const fence = FENCE.exec(line);
	if (fence !== null) {
		const mark = fence[1] ?? "```";
		const body: string[] = [];
		let next = at + 1;
		while (next < rows.length && !closesFence(rows[next] ?? "", mark)) body.push(rows[next++] ?? "");
		return { block: { type: "code", lang: fence[2] ?? "", text: body.join("\n") }, next: next + 1 };
	}
	const heading = HEADING.exec(line);
	if (heading !== null) {
		const hashes = heading[1]?.length ?? 1;
		const level = hashes === 1 ? 1 : hashes === 2 ? 2 : 3;
		return { block: { type: "heading", level, content: inline(heading[2] ?? "") }, next: at + 1 };
	}
	if (RULE.test(line)) return { block: { type: "rule" }, next: at + 1 };
	if (isTableStart(rows, at)) return readTable(rows, at);
	const marker = MARKER.exec(line);
	if (marker !== null) return readList(rows, at, marker);
	const paragraph = [line];
	let next = at + 1;
	while (next < rows.length && (rows[next] ?? "").trim() !== "" && !startsBlock(rows, next))
		paragraph.push(rows[next++] ?? "");
	return { block: { type: "paragraph", content: inline(paragraph.join("\n")) }, next };
}

function closesFence(line: string, mark: string): boolean {
	const trimmed = line.trim();
	return (
		line.search(/\S/) <= 3 && trimmed.length >= mark.length && [...trimmed].every((char) => char === mark[0])
	);
}

function cells(row: string): string[] {
	return row
		.trim()
		.replace(/^\|/, "")
		.replace(/\|$/, "")
		.split("|")
		.map((cell) => cell.trim());
}

function alignOf(cell: string): Align {
	if (cell.startsWith(":") && cell.endsWith(":")) return "center";
	if (cell.endsWith(":")) return "right";
	return cell.startsWith(":") ? "left" : null;
}

function readTable(rows: string[], at: number): { block: Block; next: number } {
	const head = cells(rows[at] ?? "");
	const align = cells(rows[at + 1] ?? "").map(alignOf);
	const body: Inline[][][] = [];
	let next = at + 2;
	while (next < rows.length && (rows[next] ?? "").includes("|") && (rows[next] ?? "").trim() !== "") {
		const row = cells(rows[next++] ?? "");
		body.push(head.map((_, column) => inline(row[column] ?? "")));
	}
	return {
		block: {
			type: "table",
			align: head.map((_, column) => align[column] ?? null),
			head: head.map(inline),
			rows: body,
		},
		next,
	};
}

function readList(rows: string[], at: number, first: RegExpExecArray): { block: Block; next: number } {
	const indent = first[1]?.length ?? 0;
	const ordered = /\d/.test(first[2] ?? "");
	const items: string[][] = [];
	let next = at;
	while (next < rows.length) {
		const line = rows[next] ?? "";
		const marker = MARKER.exec(line);
		if (marker !== null && (marker[1]?.length ?? 0) === indent && /\d/.test(marker[2] ?? "") === ordered) {
			items.push([line.slice(marker[0].length)]);
			next += 1;
			continue;
		}
		if (line.trim() === "") {
			const following = rows.slice(next).findIndex((row) => row.trim() !== "");
			const resume = following === -1 ? undefined : rows[next + following];
			if (resume === undefined || (leading(resume) <= indent && !sameList(resume, indent, ordered))) break;
			items.at(-1)?.push("");
			next += 1;
			continue;
		}
		if (leading(line) > indent || (marker === null && !startsBlock(rows, next))) {
			items.at(-1)?.push(line.slice(Math.min(leading(line), indent + 2 + (ordered ? 1 : 0))));
			next += 1;
			continue;
		}
		break;
	}
	const start = ordered ? Number.parseInt(first[2] ?? "1", 10) : 1;
	return {
		block: { type: "list", ordered, start, items: items.map((item) => parse(item.join("\n"))) },
		next,
	};
}

function sameList(line: string, indent: number, ordered: boolean): boolean {
	const marker = MARKER.exec(line);
	return marker !== null && (marker[1]?.length ?? 0) === indent && /\d/.test(marker[2] ?? "") === ordered;
}

function leading(line: string): number {
	return line.length - line.trimStart().length;
}

const INLINE = new RegExp(
	[
		/\\([!-/:-@[-`{-~])/.source,
		/(`+)([^`]|[^`][\s\S]*?[^`])\2(?!`)/.source,
		/!\[([^\]\n]*)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/.source,
		/\[([^\]\n]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/.source,
		/<(https?:\/\/[^\s<>]+)>/.source,
		/\*\*(?=\S)([\s\S]*?\S)\*\*/.source,
		/(?<![\w])__(?=\S)([\s\S]*?\S)__(?![\w])/.source,
		/\*(?=[^\s*])([\s\S]*?[^\s*])\*/.source,
		/(?<![\w])_(?=[^\s_])([\s\S]*?[^\s_])_(?![\w])/.source,
		/(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"*_])/.source,
		/\n/.source,
	].join("|"),
	"g",
);

function linkOrText(raw: string, content: Inline[], fallback: string): Inline {
	const href = safeHref(raw);
	return href === null ? { type: "text", text: fallback } : { type: "link", href, content };
}

function token(match: RegExpExecArray | RegExpMatchArray): Inline {
	const [, escaped, , code, alt, src, label, url, angled, strong, strongUnder, em, emUnder, bare] = match;
	if (escaped !== undefined) return { type: "text", text: escaped };
	if (code !== undefined) return { type: "code", text: code.replace(/^ ([\s\S]*[^ ][\s\S]*) $/, "$1") };
	if (src !== undefined) {
		const artifact = ARTIFACT_PATH.exec(src)?.[1];
		return artifact === undefined
			? { type: "text", text: alt ?? "" }
			: { type: "image", artifact, alt: alt ?? "" };
	}
	if (url !== undefined) return linkOrText(url, inline(label ?? ""), label ?? "");
	if (angled !== undefined) return linkOrText(angled, [{ type: "text", text: angled }], angled);
	const emphasis = strong ?? strongUnder;
	if (emphasis !== undefined) return { type: "strong", content: inline(emphasis) };
	const italic = em ?? emUnder;
	if (italic !== undefined) return { type: "em", content: inline(italic) };
	if (bare !== undefined) return linkOrText(bare, [{ type: "text", text: bare }], bare);
	return { type: "break" };
}

function inline(text: string): Inline[] {
	const out: Inline[] = [];
	const push = (node: Inline) => {
		const last = out.at(-1);
		if (node.type === "text" && last?.type === "text")
			out[out.length - 1] = { type: "text", text: last.text + node.text };
		else if (node.type !== "text" || node.text !== "") out.push(node);
	};
	let at = 0;
	for (const match of text.matchAll(INLINE)) {
		push({ type: "text", text: text.slice(at, match.index) });
		push(token(match));
		at = match.index + match[0].length;
	}
	push({ type: "text", text: text.slice(at) });
	return out;
}

export function closeOpen(text: string): string {
	const fences = text.match(/^ {0,3}(```|~~~)/gm)?.length ?? 0;
	if (fences % 2 === 1) return text;
	let closed = text
		.replace(/!?\[([^\]\n]*)\]\([^)\s]*$/, "$1")
		.replace(/!?\[([^\]\n]*)$/, "$1")
		.trimEnd();
	const tail = closed.slice(closed.lastIndexOf("\n\n") + 1);
	const unescaped = tail.replace(/\\./g, "");
	const codeless = unescaped.replace(/`[^`\n]*`/g, "");
	if ((unescaped.match(/`/g)?.length ?? 0) % 2 === 1) return `${closed}\``;
	if ((codeless.match(/\*\*/g)?.length ?? 0) % 2 === 1) closed += "**";
	return closed;
}

export function plainText(blocks: readonly Block[]): string {
	return blocks.map(plainBlock).join("\n\n");
}

function plainBlock(block: Block): string {
	switch (block.type) {
		case "paragraph":
		case "heading":
			return plainInline(block.content);
		case "code":
			return block.text;
		case "rule":
			return "———";
		case "list":
			return block.items
				.map((item, index) => `${block.ordered ? `${block.start + index}.` : "•"} ${plainText(item)}`)
				.join("\n");
		case "table":
			return [block.head, ...block.rows].map((row) => row.map(plainInline).join(" | ")).join("\n");
	}
}

export function plainInline(nodes: readonly Inline[]): string {
	return nodes.map(plainNode).join("");
}

function plainNode(node: Inline): string {
	switch (node.type) {
		case "text":
		case "code":
			return node.text;
		case "strong":
		case "em":
		case "link":
			return plainInline(node.content);
		case "image":
			return node.alt;
		case "break":
			return "\n";
	}
}
