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
} from "../shared/markdown";
import { Markdown } from "../web/src/chat/markdown";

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
		expect(safeHref("/artifacts/iabc123")?.url).toBe("/artifacts/iabc123");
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
				expect(url).toMatch(/^(https?:\/\/|\/artifacts\/)/);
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
