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
import { rowsOf, turnsOf } from "@web/chat/rows";
import { Thread } from "@web/chat/thread";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

const conversationId = 1 as ConversationId;

function entry(id: number, fields: Omit<EntryRecord, "id" | "conversationId">): TranscriptItem {
	return { kind: "entry", entry: { id: id as EntryId, conversationId, ...fields } };
}

const owner = (id: number, text: string, channel = "web", inbound = `${channel}:${id}`) =>
	entry(id, {
		kind: "app.inbound",
		model: [{ role: "user", content: text, timestamp: 0 }],
		data: { channel, inbound },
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
			"|Start of conversation|First question|An |answer|Saved as {{vault:github}}|From my phone|via Telegram|Second answer|Still sending|No answer: model_error. Overloaded|",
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

	it("anchors only the message being sent, never the history, and keeps content-visibility off", () => {
		const anchorsOf = (html: string) =>
			[...html.matchAll(/data-scroll-anchor="(\w+)"/g)].map(([, value]) => value);
		expect(anchorsOf(render(items))).toEqual(["false", "false", "false", "false", "false"]);
		const sending = render(items, {}, [{ id: "w1", text: "Still sending" }]);
		expect(anchorsOf(sending)).toEqual(["false", "false", "false", "false", "false", "true"]);
		expect(sending).not.toContain("content-visibility");
	});

	it("keeps every turn's key when the server places a sent message, so the scroller keeps its pinned turn", () => {
		const keys = (all: TranscriptItem[], sending: { id: string; text: string }[]) =>
			turnsOf(rowsOf(all), sending).map((turn) => turn.key);
		const sending = keys(items, [{ id: "w1", text: "Hello" }]);
		expect(keys([...items, owner(6, "Hello", "web", "web:w1")], [])).toEqual(sending);
		expect(keys([...items, owner(6, "Hello", "telegram")], [])).not.toEqual(sending);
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

	it("shows the model's thinking behind a running Thinking line, and each tool it calls", () => {
		const live = (content: JsonObject[]) => render(items, { run: {}, generation: { message: { content } } });
		const lines = (html: string) =>
			[...html.matchAll(/data-slot="trace-line" data-status="(\w+)"[^>]*>(.*?)<\/span><\/span>/g)].map(
				([, status, inner]) => `${status}:${text(inner ?? "")}`,
			);

		const thinking = live([{ type: "thinking", thinking: "Let me see" }]);
		expect(lines(thinking)).toEqual(["running:|Thinking"]);
		expect(thinking).toContain('data-slot="trace-collapsible-trigger"');

		const tool = live([{ type: "toolCall", id: "t1", name: "web_search", arguments: {} }]);
		expect(lines(tool)).toEqual(["running:|Using web_search"]);

		const both = live([
			{ type: "thinking", thinking: "" },
			{ type: "text", text: "Here" },
		]);
		expect(lines(both)).toEqual([]);
		expect(text(both)).toContain("|Here|");
	});

	it("offers Copy under each finished reply and not under the streaming one", () => {
		const html = render(items, {
			run: {},
			generation: { message: { content: [{ type: "text", text: "Still writing" }] } },
		});
		const copies = [...html.matchAll(/data-slot="message-copy-button"[^>]*aria-label="(\w+)"/g)];
		expect(copies.map(([, label]) => label)).toEqual(["Copy", "Copy"]);
		expect(html.lastIndexOf('data-slot="message-copy-button"')).toBeLessThan(html.indexOf("Still writing"));
	});

	it("shows no note for an entry kind named after an Object property", () => {
		const html = render([entry(9, { kind: "toString", data: { name: "x" } })]);
		expect(html).not.toContain("{{vault:");
		expect(html).not.toContain("function");
	});

	it("invites the first message in an empty conversation", () => {
		const html = render([]);
		expect(html).toContain('data-slot="empty"');
		expect(text(html)).toContain("|Say something to start.|");
		expect(html).not.toContain("Start of conversation");
	});

	it("drops the invitation once a new conversation has a run or a failure", () => {
		const running = text(render([], { run: {} }));
		expect(running).toContain("|Thinking|");
		expect(running).not.toContain("Say something to start.");
		const failed = text(render([], { runFailure: { reason: "model_error", detail: "Overloaded" } }));
		expect(failed).not.toContain("Say something to start.");
	});
});

const markdown = (text: string, streaming = false) =>
	renderToStaticMarkup(createElement(Markdown, { text, streaming }));

const HOSTILE = [
	"<img src=x onerror=alert(1)>",
	"<script>alert(1)</script>",
	"[click](JaVaScRiPt:alert(1))",
	"[click](jav&#x61;script:alert(1))",
	"[click](java\tscript:alert(1))",
	"[click](vbscript:msgbox(1))",
	"[click](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)",
	"![leak](https://evil.example/pixel.png?secret=1)",
	"![inline](data:image/png;base64,iVBORw0KGgo=)",
	'<a href="javascript:alert(1)">x</a>',
	"[x](//evil.example)",
];

describe("markdown in web chat", () => {
	it("renders hostile input as inert text, with no URL off the allowlist", () => {
		const html = markdown(HOSTILE.join("\n\n"));
		const tags = [...html.matchAll(/<(\w+)([^>]*)>/g)];
		expect(new Set(tags.map(([, name]) => name))).toEqual(new Set(["div", "p"]));
		for (const [, , attributes = ""] of tags) expect(attributes).not.toMatch(/\son/i);
		expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
		expect(text(html)).toContain("leak");
	});

	it("links http, https and artifact paths, and shows only artifact images", () => {
		const html = markdown(
			"[a](https://example.com/a_(b)) ![shot](/artifacts/iabc123) ![x](https://evil.example/x.png)",
		);
		const urls = [...html.matchAll(/(?:href|src)="([^"]*)"/g)].map(([, url]) => url);
		expect(urls).toEqual(["https://example.com/a_(b)", "/api/artifacts/iabc123", "/api/artifacts/iabc123"]);
		expect(text(html)).toMatch(/\bx\|$/);
	});

	it("never nests a link and reads ***a*** as bold and italic", () => {
		expect(markdown("[visit https://evil.com](https://good.com)").match(/<a /g)).toHaveLength(1);
		expect(markdown("***a***")).toContain("<em><strong>a</strong></em>");
	});

	it("closes a streaming answer's open markers, and leaves a finished answer as written", () => {
		expect(markdown("Try **bo", true)).toContain("Try <strong>bo</strong>");
		expect(markdown("Say *hi", true)).toContain("<em>hi</em>");
		expect(markdown("Say __hi", true)).toContain("<strong>hi</strong>");
		expect(text(markdown("snake_case and *star"))).toContain("|snake_case and *star|");
	});

	it("renders a fence as a code block whose Copy waits for the fence to close", () => {
		const open = markdown("```sh\nls\n**x", true);
		expect(open).toContain('data-slot="code-block"');
		expect(text(open)).toContain("|sh|");
		expect(text(open)).toContain("|ls\n**x|");
		expect(open).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Copy"/);
		expect(markdown("```sh\nls\n```")).not.toContain('disabled=""');
	});
});
