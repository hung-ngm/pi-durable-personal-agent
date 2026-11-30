import type { ConversationView } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { allIds, context, entryIds, Tab } from "../support/chat-paging";

describe("chat paging", () => {
	it("resumes after 120 missed with the newest 50 and one gap that fillGap closes", async () => {
		const seeding = await Tab.open();
		await seeding.burst("seed", 60);
		seeding.close();
		const tab = await Tab.open();
		await tab.until(() => true);
		const { transcript } = tab;
		tab.close();
		const before = await allIds();

		const other = await Tab.open();
		await other.burst("away", 120);
		other.close();
		const missed = (await allIds()).slice(before.length);
		expect(missed.length).toBeGreaterThan(100);

		const resumed = await Tab.open(transcript.resume?.from);
		await resumed.until(() => true);
		expect(resumed.firstView?.entries.map((entry) => entry.id)).toEqual(missed.slice(-50));
		let view = transcript.merge(resumed.raw as ConversationView);
		resumed.close();
		const gaps = () => view.items.filter((item) => item.kind === "gap");
		expect(gaps()).toHaveLength(1);
		for (let gap = gaps()[0]; gap?.kind === "gap"; gap = gaps()[0])
			view = await transcript.fillGap(gap, context);
		const held = entryIds(view);
		expect(held.slice(held.findIndex((id) => id === missed[0]))).toEqual(missed);
	}, 60_000);
});
