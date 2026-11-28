import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type {
	ConversationId,
	EntryId,
	EntryRecord,
	JsonObject,
	TranscriptItem,
	TranscriptView,
} from "@earendil-works/pi-durable";
import { Markdown } from "@web/chat/markdown";
import { Thread } from "@web/chat/thread";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
	type Block,
	closeOpen,
	type Inline,
	parse,
	plainText,
	safeHref,
	splitBlocks,
} from "../../shared/markdown";

const conversationId = 1 as ConversationId;

function entry(id: number, fields: Omit<EntryRecord, "id" | "conversationId">): TranscriptItem {
	return { kind: "entry", entry: { id: id as EntryId, conversationId, ...fields } };
}

const owner = (id: number, text: string, channel = "web") =>
	entry(id, {
		kind: "app.inbound",
		model: [{ role: "user", content: text, timestamp: 0 }],
		data: { channel },
	});
const agent = (id: number, text: string) =>
	entry(id, { kind: "pi.message", model: [fauxAssistantMessage(text)] });

function render(
	items: TranscriptItem[],
	live: JsonObject = {},
	waiting: { id: string; text: string }[] = [],
) {
	const view: TranscriptView = {
		conversation: { id: conversationId },
		docs: { "pi.live": live },
		items,
	};
	return renderToStaticMarkup(
		createElement(Thread, { view, waiting, cards: undefined, approvals: [], setups: [] }),
	);
}

const text = (html: string) => html.replace(/<[^>]*>/g, "|").replace(/\|+/g, "|");

describe("chat thread", () => {
	const items = [
		owner(1, "First question"),
		agent(2, "An **answer**"),
		entry(3, { kind: "app.vault_saved", data: { name: "github" } }),
		owner(4, "From my phone", "telegram"),
		agent(5, "Second answer"),
	];

	it("shows the start, messages in order, a vault note, a pending message and a failure", () => {
		const html = render(items, { runFailure: { reason: "model_error", detail: "Overloaded" } }, [
			{ id: "w1", text: "Still sending" },
		]);
		expect(text(html)).toContain(
			"|Start of conversation|First question|An |answer|Saved as {{vault:github}}|From my phone|via Telegram|Second answer|No answer: model_error. Overloaded|Still sending|",
		);
		expect(html.indexOf("Start of conversation")).toBeLessThan(
			html.indexOf('data-slot="message-scroller-content"'),
		);
		const ownerRows = [...html.matchAll(/<div data-slot="message" data-align="(\w+)"[^>]*>/g)];
		expect(ownerRows.map(([, align]) => align)).toEqual(["end", "start", "end", "start", "end"]);
		expect(ownerRows.at(-1)?.[0]).toContain("opacity-60");
		expect(html).toMatch(/data-slot="alert"[^>]*role="alert"/);
		expect(html).toContain("<strong>answer</strong>");
	});

	it("anchors no item and keeps content-visibility off", () => {
		const html = render(items);
		const anchors = [...html.matchAll(/data-scroll-anchor="(\w+)"/g)].map(([, value]) => value);
		expect(anchors).toHaveLength(5);
		expect(anchors.every((value) => value === "false")).toBe(true);
		expect(html).not.toContain("content-visibility");
	});

	it("puts the load trigger before the content when older messages exist", () => {
		const html = render([{ kind: "earlier" }, ...items.slice(2)]);
		expect(html).not.toContain("Start of conversation");
		expect(html.indexOf("Load earlier")).toBeGreaterThan(-1);
		expect(html.indexOf("Load earlier")).toBeLessThan(html.indexOf('data-slot="message-scroller-content"'));
	});

	it("shows Thinking while a run has no text, and the streaming text once it has", () => {
		expect(text(render(items, { run: {} }))).toContain("|Thinking|");
		const streaming = render(items, {
			run: {},
			generation: { message: { content: [{ type: "text", text: "Half **writ" }] } },
		});
		expect(streaming).not.toContain("Thinking");
		expect(streaming).toContain("<strong>writ</strong>");
	});

	it("keeps Thinking while the model streams only thinking or a tool call", () => {
		for (const block of [
			{ type: "thinking", thinking: "Let me see" },
			{ type: "toolCall", id: "t1", name: "web_search", arguments: {} },
		]) {
			const html = render(items, { run: {}, generation: { message: { content: [block] } } });
			expect(text(html)).toContain("|Thinking|");
		}
	});

	it("shows no note for an entry kind named after an Object property", () => {
		const html = render([entry(9, { kind: "toString", data: { name: "x" } })]);
		expect(html).not.toContain("{{vault:");
		expect(html).not.toContain("function");
	});

	it("invites the first message in an empty conversation", () => {
		const html = render([]);
		expect(text(html)).toContain("|Say something to start.|");
		expect(html).not.toContain("Start of conversation");
	});
});

const HOSTILE = [
	"<img src=x onerror=alert(1)>",
	"<script>alert(1)</script>",
	"[click](JaVaScRiPt:alert(1))",
	"[click](jav&#x61;script:alert(1))",
	"[click](java\tscript:alert(1))",
	"[click](vbscript:msgbox(1))",
	"[click](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)",
	"![leak](https://evil.example/pixel.png?secret=1)",
	'<a href="javascript:alert(1)">x</a>',
	"[x](//evil.example)",
];

function inlines(blocks: readonly Block[]): Inline[] {
	const nested = (nodes: readonly Inline[]): Inline[] =>
		nodes.flatMap((node) =>
			node.type === "strong" || node.type === "em" || node.type === "link"
				? [node, ...nested(node.content)]
				: [node],
		);
	return blocks.flatMap((block) => {
		switch (block.type) {
			case "paragraph":
			case "heading":
				return nested(block.content);
			case "list":
				return block.items.flatMap(inlines);
			case "table":
				return [...block.head, ...block.rows.flat()].flatMap(nested);
			default:
				return [];
		}
	});
}

describe("markdown", () => {
	it("parses the chat subset into a tree", () => {
		const blocks = parse(
			[
				"## Plan",
				"",
				"Some **bold**, *em*, `code` and [a link](https://example.com/a_(b)).",
				"",
				"- one",
				"- two",
				"  1. nested",
				"",
				"| Name | Qty |",
				"| :--- | ---: |",
				"| tea | 2 |",
				"",
				"```ts",
				"const x = 1;",
				"```",
				"",
				"---",
			].join("\n"),
		);
		expect(blocks.map((block) => block.type)).toEqual([
			"heading",
			"paragraph",
			"list",
			"table",
			"code",
			"rule",
		]);
		expect(blocks[0]).toMatchObject({ type: "heading", level: 2 });
		const kinds = inlines([blocks[1] as Block]).map((node) => node.type);
		expect(kinds).toEqual([
			"text",
			"strong",
			"text",
			"text",
			"em",
			"text",
			"text",
			"code",
			"text",
			"link",
			"text",
			"text",
		]);
		const link = inlines([blocks[1] as Block]).find((node) => node.type === "link");
		expect(link?.type === "link" && link.href.url).toBe("https://example.com/a_(b)");
		expect(blocks[2]).toMatchObject({
			type: "list",
			ordered: false,
			items: [[{ type: "paragraph" }], [{ type: "paragraph" }, { type: "list", ordered: true }]],
		});
		expect(blocks[3]).toMatchObject({ type: "table", align: ["left", "right"] });
		expect(blocks[4]).toEqual({ type: "code", lang: "ts", text: "const x = 1;" });
	});

	it("keeps snake_case words and escaped markers as text", () => {
		expect(plainText(parse("call get_user_id and \\*not em\\*"))).toBe("call get_user_id and *not em*");
		expect(inlines(parse("call get_user_id")).map((node) => node.type)).toEqual(["text"]);
	});

	it("turns every hostile input into text with no link or image off the allowlist", () => {
		for (const input of HOSTILE) {
			for (const node of inlines(parse(input))) {
				if (node.type === "link") expect(node.href.url).toMatch(/^https?:\/\//);
				expect(node.type).not.toBe("image");
			}
		}
		expect(plainText(parse(HOSTILE[0] ?? ""))).toBe("<img src=x onerror=alert(1)>");
		expect(plainText(parse(HOSTILE[7] ?? ""))).toBe("leak");
	});

	it("makes links only for http, https and artifact paths", () => {
		expect(safeHref("https://example.com")?.url).toBe("https://example.com/");
		expect(safeHref("/artifacts/iabc123")?.url).toBe("/api/artifacts/iabc123");
		for (const raw of ["javascript:alert(1)", "/artifacts/../api/me", "/api/me", "ftp://x", "mailto:a@b.c"])
			expect(safeHref(raw)).toBeNull();
		expect(parse("![shot](/artifacts/iabc123)")).toEqual([
			{ type: "paragraph", content: [{ type: "image", artifact: "iabc123", alt: "shot" }] },
		]);
	});

	it("renders a half-written answer as it will once complete", () => {
		expect(parse(closeOpen("Look:\n\n```js\nconst a = 1;\nconst b"))).toEqual([
			{ type: "paragraph", content: [{ type: "text", text: "Look:" }] },
			{ type: "code", lang: "js", text: "const a = 1;\nconst b" },
		]);
		expect(parse(closeOpen("This is **bo"))).toEqual([
			{
				type: "paragraph",
				content: [
					{ type: "text", text: "This is " },
					{ type: "strong", content: [{ type: "text", text: "bo" }] },
				],
			},
		]);
		expect(parse(closeOpen("Run `npm i"))[0]).toMatchObject({
			content: [{ type: "text" }, { type: "code", text: "npm i" }],
		});
		expect(plainText(parse(closeOpen("See [the docs](https://exa")))).toBe("See the docs");
	});

	it("splits source between top-level blocks", () => {
		expect(splitBlocks("# A\n\npara one\nline two\n\n- x\n- y\n\n```\ncode\n\nmore\n```")).toEqual([
			"# A",
			"para one\nline two",
			"- x\n- y",
			"```\ncode\n\nmore\n```",
		]);
	});

	it("renders hostile input in web chat as inert text", () => {
		const html = renderToStaticMarkup(createElement(Markdown, { text: HOSTILE.join("\n\n") }));
		const tags = [...html.matchAll(/<(\w+)([^>]*)>/g)];
		expect(new Set(tags.map(([, name]) => name))).toEqual(new Set(["div", "p"]));
		for (const [, , attributes = ""] of tags) {
			expect(attributes).not.toMatch(/\son/i);
			for (const [, url] of attributes.matchAll(/(?:href|src)="([^"]*)"/g))
				expect(url).toMatch(/^(https?:\/\/|\/api\/artifacts\/)/);
		}
		expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
	});

	it("renders a streaming answer's open code fence as one code block and **bo as bold", () => {
		const html = renderToStaticMarkup(createElement(Markdown, { text: "Try **bo", streaming: true }));
		expect(html.replace(/ class="[^"]*"/g, "")).toBe("<div><p>Try <strong>bo</strong></p></div>");
		const code = renderToStaticMarkup(createElement(Markdown, { text: "```sh\nls\n**x", streaming: true }));
		expect(code.replace(/ class="[^"]*"/g, "")).toBe("<div><pre><code>ls\n**x</code></pre></div>");
	});

	it("marks nested bullet lists disc, circle, then square, and numbers ordered lists at any depth", () => {
		const html = renderToStaticMarkup(
			createElement(Markdown, { text: "- one\n  - two\n    1. three\n       - four" }),
		);
		const lists = [...html.matchAll(/<(ul|ol)[^>]*class="([^"]*)"/g)].map(([, tag, classes = ""]) => [
			tag,
			classes.split(" ").find((name) => name.startsWith("list-")),
		]);
		expect(lists).toEqual([
			["ul", "list-disc"],
			["ul", "list-[circle]"],
			["ol", "list-decimal"],
			["ul", "list-[square]"],
		]);
	});
});
