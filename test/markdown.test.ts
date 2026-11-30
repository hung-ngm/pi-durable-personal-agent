import { describe, expect, it } from "vitest";
import { MAX_TEXT } from "../shared/contracts";
import { Href } from "../shared/href";
import { type Block, type Inline, parse, plainText, splitBlocks } from "../src/channels/telegram/markdown";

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

describe("markdown for Telegram", () => {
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
		expect(inlines([blocks[1] as Block]).map((node) => node.type)).toEqual([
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

	it("turns every hostile input into text with no link off the allowlist", () => {
		for (const input of HOSTILE)
			for (const node of inlines(parse(input)))
				if (node.type === "link") expect(node.href.url).toMatch(/^https?:\/\//);
		expect(plainText(parse(HOSTILE[0] ?? ""))).toBe("<img src=x onerror=alert(1)>");
		expect(plainText(parse(HOSTILE[7] ?? ""))).toBe("leak");
	});

	it("makes links only for http, https and artifact paths, and images only for artifacts", () => {
		expect(Href.parse("https://example.com")?.url).toBe("https://example.com/");
		expect(Href.parse("/artifacts/iabc123")?.url).toBe("/api/artifacts/iabc123");
		for (const raw of ["javascript:alert(1)", "/artifacts/../api/me", "/api/me", "ftp://x", "mailto:a@b.c"])
			expect(Href.parse(raw)).toBeNull();
		expect(Href.artifact("/artifacts/iabc123")?.url).toBe("/api/artifacts/iabc123");
		expect(Href.artifact("https://evil.example/x.png")).toBeNull();
	});

	it("splits source between top-level blocks", () => {
		expect(splitBlocks("# A\n\npara one\nline two\n\n- x\n- y\n\n```\ncode\n\nmore\n```")).toEqual([
			"# A",
			"para one\nline two",
			"- x\n- y",
			"```\ncode\n\nmore\n```",
		]);
	});

	it("parses a full message of unclosed emphasis in linear time", () => {
		const full = "**a ".repeat(MAX_TEXT / 4);
		const quarter = "**a ".repeat(MAX_TEXT / 16);
		const timed = (sources: string[]) => {
			const start = performance.now();
			for (const source of sources) parse(source);
			return performance.now() - start;
		};
		timed([full]);
		const rounds = Array.from(
			{ length: 5 },
			() => [timed([quarter, quarter, quarter, quarter]), timed([full])] as const,
		);
		const best = (pick: 0 | 1) => Math.min(...rounds.map((round) => round[pick]));
		expect(best(1) / best(0)).toBeLessThan(1.5);
		expect(plainText(parse("**a ".repeat(2000)))).toContain("**a **a");
	});

	it("never puts a link inside a link", () => {
		const nodes = inlines(parse("[visit https://evil.com](https://good.com)"));
		expect(nodes.filter((node) => node.type === "link")).toHaveLength(1);
		expect(nodes[0]).toMatchObject({
			type: "link",
			content: [{ type: "text", text: "visit https://evil.com" }],
		});
	});

	it("reads ***a*** as bold and italic", () => {
		expect(parse("***a***")).toEqual([
			{
				type: "paragraph",
				content: [{ type: "em", content: [{ type: "strong", content: [{ type: "text", text: "a" }] }] }],
			},
		]);
	});

	it("keeps an escaped pipe inside a table cell's code", () => {
		expect(parse("| code | kind |\n| --- | --- |\n| `a \\| b` | union |")[0]).toMatchObject({
			type: "table",
			rows: [[[{ type: "code", text: "a | b" }], [{ type: "text", text: "union" }]]],
		});
	});

	it("keeps a bare URL with parentheses whole", () => {
		const link = inlines(parse("See https://en.wikipedia.org/wiki/Foo_(bar) now")).find(
			(node) => node.type === "link",
		);
		expect(link?.type === "link" && link.href.url).toBe("https://en.wikipedia.org/wiki/Foo_(bar)");
	});
});
