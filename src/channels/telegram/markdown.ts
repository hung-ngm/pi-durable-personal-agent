import { Href } from "@pi-agent/contracts/href";
import type { PhrasingContent, Root, RootContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

export type Inline =
	| { type: "text"; text: string }
	| { type: "strong" | "em"; content: Inline[] }
	| { type: "code"; text: string }
	| { type: "link"; href: Href; content: Inline[] }
	| { type: "break" };

export type Align = "left" | "center" | "right" | null;

export type Block =
	| { type: "paragraph"; content: Inline[] }
	| { type: "heading"; level: 1 | 2 | 3; content: Inline[] }
	| { type: "list"; ordered: boolean; start: number; items: Block[][] }
	| { type: "code"; lang: string; text: string }
	| { type: "table"; align: Align[]; head: Inline[][]; rows: Inline[][][] }
	| { type: "rule" };

const tree = (source: string): Root =>
	fromMarkdown(source, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });

export function parse(source: string): Block[] {
	return tree(source).children.flatMap(block);
}

export function splitBlocks(source: string): string[] {
	return tree(source).children.flatMap((node) => {
		const from = node.position?.start.offset;
		const to = node.position?.end.offset;
		return from === undefined || to === undefined || block(node).length === 0 ? [] : [source.slice(from, to)];
	});
}

function block(node: RootContent): Block[] {
	switch (node.type) {
		case "paragraph":
			return [{ type: "paragraph", content: inlines(node.children) }];
		case "heading":
			return [
				{
					type: "heading",
					level: node.depth === 1 ? 1 : node.depth === 2 ? 2 : 3,
					content: inlines(node.children),
				},
			];
		case "thematicBreak":
			return [{ type: "rule" }];
		case "code":
			return [{ type: "code", lang: node.lang?.match(/^[\w+#.-]*/)?.[0] ?? "", text: node.value }];
		case "blockquote":
			return node.children.flatMap(block);
		case "list":
			return [
				{
					type: "list",
					ordered: node.ordered === true,
					start: node.start ?? 1,
					items: node.children.map((item) => item.children.flatMap(block)),
				},
			];
		case "table": {
			const [head, ...rows] = node.children.map((row) => row.children.map((cell) => inlines(cell.children)));
			return [{ type: "table", align: node.align ?? [], head: head ?? [], rows }];
		}
		case "html":
			return [{ type: "paragraph", content: [{ type: "text", text: node.value }] }];
		default:
			return [];
	}
}

function inlines(nodes: readonly PhrasingContent[]): Inline[] {
	return nodes.flatMap(inline);
}

function inline(node: PhrasingContent): Inline[] {
	switch (node.type) {
		case "text":
		case "html":
			return [{ type: "text", text: node.value }];
		case "inlineCode":
			return [{ type: "code", text: node.value }];
		case "strong":
			return [{ type: "strong", content: inlines(node.children) }];
		case "emphasis":
			return [{ type: "em", content: inlines(node.children) }];
		case "delete":
		case "linkReference":
			return inlines(node.children);
		case "break":
			return [{ type: "break" }];
		case "link": {
			const href = Href.parse(node.url);
			const content = inlines(node.children);
			return href === null ? content : [{ type: "link", href, content }];
		}
		case "image":
		case "imageReference":
			return [{ type: "text", text: node.alt ?? "" }];
		default:
			return [];
	}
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
		case "break":
			return "\n";
	}
}
