import { SELF } from "cloudflare:test";
import type { ConversationView, TranscriptView } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { allIds, context, entries, entryIds, session, Tab } from "../support/chat-paging";

describe("chat paging", () => {
	it("refuses the entries route without a session or with any other query", async () => {
		expect((await entries("order=descending&max=10", "")).status).toBe(401);
		for (const query of [
			"order=descending&max=10&limit=5",
			"order=descending&max=10&conversationId=1",
			"order=ascending&min=20&max=10",
			"order=descending&max=1.5",
			"order=descending&max=abc",
			"order=descending",
			"order=sideways&max=10",
			"order=descending&max=10&max=11",
		])
			expect((await entries(query)).status, query).toBe(400);
		const foreign = await SELF.fetch("https://agent.test/api/chat", {
			headers: { Upgrade: "websocket", Cookie: session.cookie, Origin: "https://evil.example" },
		});
		expect(foreign.status).toBe(403);
	});

	it("opens on the newest 50, keeps every live entry, and pages back to the first", async () => {
		const seeding = await Tab.open();
		await seeding.burst("seed", 130);
		seeding.close();
		expect((await allIds()).length).toBeGreaterThanOrEqual(130);

		const tab = await Tab.open();
		await tab.until(() => true);
		expect(tab.firstView?.entries).toHaveLength(50);
		expect(tab.firstView?.before).toBeDefined();
		expect(tab.view?.items[0]?.kind).toBe("earlier");
		const opened = entryIds(tab.view as TranscriptView);

		await tab.burst("live", 80);
		let view = tab.view as TranscriptView;
		expect(entryIds(view).length).toBeGreaterThanOrEqual(opened.length + 80);
		expect((tab.raw as ConversationView).entries.length).toBeLessThan(entryIds(view).length);
		expect(entryIds(view).slice(0, opened.length)).toEqual(opened);
		tab.close();

		while (view.items[0]?.kind === "earlier") view = await tab.transcript.loadEarlier(context);
		const ids = entryIds(view);
		expect(new Set(ids).size).toBe(ids.length);
		expect(view.items.some((item) => item.kind !== "entry")).toBe(false);
		expect(ids).toEqual(await allIds());
	}, 60_000);

	it("resumes a dropped socket with only the entries it missed", async () => {
		const tab = await Tab.open();
		await tab.until(() => true);
		const { transcript } = tab;
		tab.close();
		const before = await allIds();

		const other = await Tab.open();
		await other.burst("missed", 1);
		other.close();
		const missed = (await allIds()).slice(before.length);
		expect(missed.length).toBeGreaterThanOrEqual(2);
		expect(missed.length).toBeLessThanOrEqual(3);

		const resumed = await Tab.open(transcript.resume?.from);
		await resumed.until(() => true);
		expect(resumed.firstView?.entries.map((entry) => entry.id)).toEqual(missed);
		const view = transcript.merge(resumed.raw as ConversationView);
		expect(view.items.some((item) => item.kind === "gap")).toBe(false);
		resumed.close();
	}, 60_000);
});
