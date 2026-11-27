import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type {
	ConversationId,
	EntryId,
	EntryRecord,
	JsonObject,
	TranscriptItem,
	TranscriptView,
} from "@earendil-works/pi-durable";
import { Thread } from "@web/chat/thread";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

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

	it("invites the first message in an empty conversation", () => {
		const html = render([]);
		expect(text(html)).toContain("|Say something to start.|");
		expect(html).not.toContain("Start of conversation");
	});
});
