import { Href } from "@pi-agent/contracts/href";
import { type Block, type Inline, parse, plainInline, plainText, splitBlocks } from "./markdown";

const escapeHtml = (text: string) =>
	text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function telegramHtml(markdown: string): string {
	return blocks(parse(markdown), 0);
}

export function telegramPlain(markdown: string): string {
	return plainText(parse(markdown).map(blockWithUrls));
}

function blockWithUrls(node: Block): Block {
	switch (node.type) {
		case "paragraph":
		case "heading":
			return { ...node, content: withUrls(node.content) };
		case "list":
			return { ...node, items: node.items.map((item) => item.map(blockWithUrls)) };
		case "table":
			return { ...node, head: node.head.map(withUrls), rows: node.rows.map((row) => row.map(withUrls)) };
		default:
			return node;
	}
}

function withUrls(nodes: readonly Inline[]): Inline[] {
	return nodes.map((node): Inline => {
		if (node.type === "strong" || node.type === "em") return { ...node, content: withUrls(node.content) };
		if (node.type !== "link" || node.href.local) return node;
		const label = plainInline(node.content);
		const url = node.href.url;
		return { type: "text", text: Href.parse(label)?.url === url ? label : `${label} (${url})` };
	});
}

function blocks(nodes: readonly Block[], depth: number): string {
	return nodes.map((node) => block(node, depth)).join("\n\n");
}

function block(node: Block, depth: number): string {
	switch (node.type) {
		case "paragraph":
			return inlines(node.content);
		case "heading":
			return `<b>${inlines(node.content)}</b>`;
		case "rule":
			return "———";
		case "code":
			return node.lang === ""
				? `<pre>${escapeHtml(node.text)}</pre>`
				: `<pre><code class="language-${escapeHtml(node.lang)}">${escapeHtml(node.text)}</code></pre>`;
		case "list":
			return node.items
				.map((item, index) => {
					const marker = node.ordered ? `${node.start + index}.` : "•";
					const body = item.map((child) => block(child, depth + 1)).join("\n");
					return `${"  ".repeat(depth)}${marker} ${body}`;
				})
				.join("\n");
		case "table": {
			const rows = [node.head, ...node.rows].map((row) => row.map(plainInline));
			const widths = node.head.map((_, column) =>
				Math.max(...rows.map((row) => [...(row[column] ?? "")].length)),
			);
			const lines = rows.map((row) =>
				row
					.map((cell, column) => cell.padEnd((widths[column] ?? 0) + cell.length - [...cell].length))
					.join(" | "),
			);
			return `<pre>${escapeHtml(lines.map((line) => line.trimEnd()).join("\n"))}</pre>`;
		}
	}
}

function inlines(nodes: readonly Inline[]): string {
	return nodes.map(inline).join("");
}

function inline(node: Inline): string {
	switch (node.type) {
		case "text":
			return escapeHtml(node.text);
		case "strong":
			return `<b>${inlines(node.content)}</b>`;
		case "em":
			return `<i>${inlines(node.content)}</i>`;
		case "code":
			return `<code>${escapeHtml(node.text)}</code>`;
		case "link":
			return node.href.local
				? inlines(node.content)
				: `<a href="${escapeHtml(node.href.url)}">${inlines(node.content)}</a>`;
		case "break":
			return "\n";
	}
}

const size = (markdown: string) => telegramHtml(markdown).length;

export function chunkMarkdown(text: string, limit: number): string[] {
	const pieces = splitBlocks(text)
		.filter((source) => telegramHtml(source).trim() !== "")
		.flatMap((source) => (size(source) <= limit ? [source] : tooBig(source, limit)));
	return pack(pieces, "\n\n", (body) => body, size, limit);
}

function tooBig(source: string, limit: number): string[] {
	const parsed = parse(source);
	const [only] = parsed;
	if (parsed.length === 1 && only?.type === "code") {
		const longest = (only.text.match(/`+|~+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
		const fence = "`".repeat(Math.max(3, longest + 1));
		const wrap = (body: string) => `${fence}${only.lang}\n${body}\n${fence}`;
		const measure = (body: string) => block({ ...only, text: body }, 0).length;
		return pack(only.text.split("\n"), "\n", wrap, measure, limit);
	}
	const literal = (body: string) => body.replace(/^[ \t]+/gm, "").replace(/[!-/:-@[-`{-~]/g, "\\$&");
	return pack(telegramPlain(source).split("\n"), "\n", literal, (body) => escapeHtml(body).length, limit);
}

function pack(
	units: readonly string[],
	join: string,
	wrap: (body: string) => string,
	measure: (body: string) => number,
	limit: number,
): string[] {
	const fits = (body: string) => measure(body) <= limit;
	const out: string[] = [];
	let current: string | undefined;
	for (const unit of units.flatMap((each) => splitToFit(each, fits))) {
		const candidate = current === undefined ? unit : `${current}${join}${unit}`;
		if (current !== undefined && !fits(candidate)) {
			out.push(wrap(current));
			current = unit;
		} else current = candidate;
	}
	if (current !== undefined) out.push(wrap(current));
	return out;
}

function splitToFit(unit: string, fits: (body: string) => boolean): string[] {
	const out: string[] = [];
	let rest = [...unit];
	while (rest.length > 1 && !fits(rest.join(""))) {
		let low = 1;
		let high = rest.length - 1;
		while (low < high) {
			const middle = Math.ceil((low + high) / 2);
			if (fits(rest.slice(0, middle).join(""))) low = middle;
			else high = middle - 1;
		}
		const space = rest.lastIndexOf(" ", low);
		out.push(rest.slice(0, space > 0 ? space : low).join(""));
		rest = rest.slice(space > 0 ? space + 1 : low);
	}
	return rest.length > 0 || out.length === 0 ? [...out, rest.join("")] : out;
}
