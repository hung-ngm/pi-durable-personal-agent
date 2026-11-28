import { SELF } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { applyImmutable } from "@earendil-works/chord/delta";
import {
	ConversationTranscript,
	type ConversationView,
	type EntryLoader,
	type EntryRecord,
	type LiveState,
	type TranscriptView,
} from "@earendil-works/pi-durable";
import { beforeAll, describe, expect, it } from "vitest";
import type { EntryPage, ServerFrame } from "../shared/contracts";

import { ORIGIN, type Session, signIn } from "./helpers";

let session: Session;
beforeAll(async () => {
	session = await signIn();
});

const context = BACKGROUND_CONTEXT;

async function entries(query: string, cookie = session.cookie): Promise<Response> {
	return SELF.fetch(`https://agent.test/api/chat/entries?${query}`, { headers: { Cookie: cookie } });
}

const load: EntryLoader = async (query, limit) => {
	if (limit !== 50) throw new Error(`Page size ${limit}`);
	const params = new URLSearchParams({ order: query.order ?? "descending" });
	if (query.minEntryId !== undefined) params.set("min", String(query.minEntryId));
	params.set("max", String(query.maxEntryId));
	const response = await entries(params.toString());
	if (!response.ok) throw new Error(`Entries ${response.status}`);
	const page = (await response.json()) as EntryPage;
	return page.more ? { items: page.entries, next: {} } : { items: page.entries };
};

async function allIds(): Promise<number[]> {
	const ids: number[] = [];
	let max = Number.MAX_SAFE_INTEGER;
	for (;;) {
		const page = (await (await entries(`order=descending&max=${max}`)).json()) as EntryPage;
		ids.unshift(...page.entries.map((entry) => entry.id).reverse());
		const oldest = page.entries.at(-1);
		if (!page.more || oldest === undefined) return ids;
		max = oldest.id - 1;
	}
}

function text(entry: EntryRecord): string {
	return (entry.model ?? [])
		.map((message) =>
			typeof message.content === "string"
				? message.content
				: message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""),
		)
		.join("");
}

class Tab {
	raw: ConversationView | undefined;
	firstView: ConversationView | undefined;
	view: TranscriptView | undefined;
	readonly transcript = new ConversationTranscript(load);
	readonly #changed = new Set<() => void>();
	readonly socket: WebSocket;

	private constructor(socket: WebSocket) {
		this.socket = socket;
		socket.addEventListener("message", (event) => {
			const frame = JSON.parse(event.data as string) as ServerFrame;
			if (frame.type === "view") {
				this.firstView ??= frame.view;
				this.raw = frame.view;
			} else if (frame.type === "ops") this.raw = applyImmutable(this.raw, frame.ops);
			else return;
			if (this.raw !== undefined) this.view = this.transcript.merge(this.raw);
			for (const notify of this.#changed) notify();
		});
		socket.accept();
	}

	static async open(from?: number): Promise<Tab> {
		const query = from === undefined ? "" : `?from=${from}`;
		const response = await SELF.fetch(`https://agent.test/api/chat${query}`, {
			headers: { Upgrade: "websocket", Cookie: session.cookie, Origin: ORIGIN },
		});
		if (response.webSocket === null) throw new Error(`No socket: ${response.status}`);
		return new Tab(response.webSocket);
	}

	until(check: (view: ConversationView) => boolean, ms = 20_000): Promise<ConversationView> {
		return new Promise((resolve, reject) => {
			const done = () => {
				if (this.raw === undefined || !check(this.raw)) return;
				this.#changed.delete(done);
				clearTimeout(timer);
				resolve(this.raw);
			};
			const timer = setTimeout(() => {
				this.#changed.delete(done);
				reject(new Error(`Timed out with ${this.raw?.entries.length} entries`));
			}, ms);
			this.#changed.add(done);
			done();
		});
	}

	async burst(label: string, entryCount: number): Promise<void> {
		const count = Math.ceil(entryCount / 2);
		for (let n = 0; n < count; n++)
			this.socket.send(JSON.stringify({ type: "send", id: `${label}-${n}`, text: `${label} ${n}` }));
		const last = `${label} ${count - 1}`;
		await this.until((view) => {
			const at = view.entries.findIndex((entry) => text(entry) === last);
			const live = view.docs["pi.live"] as LiveState | undefined;
			return at !== -1 && at < view.entries.length - 1 && live?.run === undefined;
		}, 50_000);
	}

	close(): void {
		this.socket.close();
	}
}

const entryIds = (view: TranscriptView) =>
	view.items.flatMap((item) => (item.kind === "entry" ? [item.entry.id] : []));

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

	it("resumes after 120 missed with the newest 50 and one gap that fillGap closes", async () => {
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
