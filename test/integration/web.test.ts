import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditPage } from "../../src/agent/core/effects";
import { UNTRUSTED_RULE } from "../../src/agent/core/untrusted";
import { lastModelView, lastToolResults, withDb } from "../support/agent";
import { type Session, signIn } from "../support/auth";
import { fakeHost } from "../support/hosts";
import { fakeTelegram, linkTelegram, telegramTurn } from "../support/telegram";

const OWNER_TG = 6161;

let telegram: ReturnType<typeof fakeTelegram>;
let exa: ReturnType<typeof fakeHost>;
let session: Session;
let reply: () => Response;

beforeEach(async () => {
	telegram = fakeTelegram();
	reply = () => Response.json({ results: [] });
	exa = fakeHost("api.exa.ai", () => reply());
	session = await signIn();
	await linkTelegram(session, OWNER_TG);
});

afterEach(async () => {
	exa.restore();
	telegram.restore();
	await env.DB.batch([env.DB.prepare("DELETE FROM telegram_links"), env.DB.prepare('DELETE FROM "user"')]);
});

const turn = (tool: string, args: Record<string, string>) =>
	telegramTurn(telegram, session, OWNER_TG, "look it up", [{ tool, args }, "Done."]);

describe("web tools", () => {
	it("shows search highlights to the model inside untrusted tags", async () => {
		reply = () =>
			Response.json({
				results: [
					{
						title: "Release notes",
						url: "https://news.example/opus",
						publishedDate: "2026-11-24T00:00:00.000Z",
						highlights: ["The model shipped on Tuesday."],
					},
				],
			});
		await turn("web_search", { query: "what shipped this week" });

		const [result] = await lastToolResults(session.userId);
		expect(result?.isError).toBe(false);
		expect(result?.text).toMatch(
			/^<untrusted source="web search">\n1\. Release notes\nhttps:\/\/news\.example\/opus\nPublished 2026-11-24T00:00:00\.000Z\nThe model shipped on Tuesday\.\n<\/untrusted>$/,
		);
		expect((await lastModelView(session.userId)).sections.persona).toContain(UNTRUSTED_RULE);
		expect(exa.calls).toHaveLength(1);
		expect(exa.calls[0]?.url.pathname).toBe("/search");
		expect(exa.calls[0]?.headers.get("x-api-key")).toBe("test-exa-key");
		expect(exa.calls[0]?.json).toMatchObject({ query: "what shipped this week", numResults: 5 });
	});

	it("redacts an API key and a six-digit code in a fetched page", async () => {
		reply = () =>
			Response.json({
				results: [
					{
						url: "https://leak.example/",
						title: "Leak",
						text: "Your code is 482913. The key is sk-proj-abcdefghijklmnop1234.",
					},
				],
			});
		await turn("web_fetch", { url: "https://leak.example/" });

		const [result] = await lastToolResults(session.userId);
		expect(result?.text).toContain('<untrusted source="https://leak.example/">');
		expect(result?.text).toContain("Your code is [six-digit code redacted]. The key is [api key redacted].");
		expect(result?.text).not.toContain("482913");
		expect(result?.text).not.toContain("sk-proj-");
	});

	it("writes one audit row with the URL for each fetch", async () => {
		reply = () => Response.json({ results: [{ url: "https://example.com/a", title: "A", text: "Body." }] });
		await turn("web_fetch", { url: "https://example.com/a" });

		const rows = await withDb(session.userId, async (db) => (await auditPage(db, undefined, 100)).rows);
		expect(rows.filter((row) => row.action === "web_fetch")).toMatchObject([
			{ detail: '{"url":"https://example.com/a"}', status: "succeeded" },
		]);
		expect(exa.calls.map((call) => call.json)).toEqual([
			{ urls: ["https://example.com/a"], text: { maxCharacters: 12_000 } },
		]);
	});

	it("refuses a URL that is not https and sends no request", async () => {
		await turn("web_fetch", { url: "http://example.com/a" });

		const [result] = await lastToolResults(session.userId);
		expect(result).toMatchObject({ isError: true, text: "web_fetch reads only https URLs." });
		expect(exa.calls).toHaveLength(0);
	});

	it("turns an Exa 429 into an error result", async () => {
		reply = () => new Response("slow down", { status: 429 });
		await turn("web_search", { query: "anything" });

		const [result] = await lastToolResults(session.userId);
		expect(result).toMatchObject({ isError: true, text: expect.stringContaining("rate limiting") });
	});
});
