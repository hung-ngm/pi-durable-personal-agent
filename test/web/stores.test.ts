import type { EntryRecord } from "@earendil-works/pi-durable";
import { viewer } from "@web/browser/live-view";
import { createChatMirror } from "@web/chat/mirror";
import { liveOf } from "@web/chat/rows";
import { chat } from "@web/chat/store";
import { type Query, query, useQuery } from "@web/lib/store";
import { createElement, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerFrame } from "../../shared/contracts";

type Deferred = { url: string; resolve: (response: Response | undefined) => void };

function fakeFetch(): Deferred[] {
	const calls: Deferred[] = [];
	vi.stubGlobal("fetch", (url: string) =>
		new Promise<Response | undefined>((resolve) => calls.push({ url, resolve })).then((response) => {
			if (response === undefined) throw new TypeError("Failed to fetch");
			return response;
		}),
	);
	return calls;
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("query", () => {
	it("keeps the newest refresh when an older poll answers last", async () => {
		const calls = fakeFetch();
		const items = query<string[]>("/api/items");
		const older = items.refresh();
		const newer = items.refresh();
		calls[1]?.resolve(json(["after the edit"]));
		await newer;
		calls[0]?.resolve(json(["before the edit"]));
		await older;
		expect(items.get()).toEqual(["after the edit"]);
	});

	it("applies the fallback on a network failure or a broken body until it has loaded once", async () => {
		const calls = fakeFetch();
		const me = query<string | null>("/api/me", { fallback: null });
		const offline = me.refresh();
		calls[0]?.resolve(undefined);
		await offline;
		expect(me.get()).toBeNull();

		const garbled = query<string | null>("/api/me", { fallback: null });
		const broken = garbled.refresh();
		calls[1]?.resolve(new Response("<html>", { status: 200 }));
		await broken;
		expect(garbled.get()).toBeNull();

		const loaded = me.refresh();
		calls[2]?.resolve(json("ada"));
		await loaded;
		const blip = me.refresh();
		calls[3]?.resolve(undefined);
		await blip;
		expect(me.get()).toBe("ada");
	});
});

describe("useQuery", () => {
	it("keeps one store across rerenders when the fallback is an inline array", () => {
		const made: Query<string[]>[] = [];
		function Items() {
			const [renders, setRenders] = useState(0);
			const [, items] = useQuery<string[]>("/api/items", { fallback: [] });
			made.push(items);
			if (renders < 3) setRenders(renders + 1);
			return null;
		}
		renderToStaticMarkup(createElement(Items));
		expect(made).toHaveLength(4);
		expect(new Set(made).size).toBe(1);
	});
});

class FakeSocket {
	static readonly OPEN = 1;
	static all: FakeSocket[] = [];
	readyState = 0;
	sent: string[] = [];
	onopen: (() => void) | null = null;
	onmessage: ((event: { data: string }) => void) | null = null;
	onclose: ((event: { code: number }) => void) | null = null;
	constructor() {
		FakeSocket.all.push(this);
	}
	send(data: string) {
		this.sent.push(data);
	}
	close() {
		this.readyState = 3;
	}
	open() {
		this.readyState = FakeSocket.OPEN;
		this.onopen?.();
	}
	frame(data: unknown) {
		this.onmessage?.({ data: typeof data === "string" ? data : JSON.stringify(data) });
	}
}

function connectChat() {
	FakeSocket.all = [];
	vi.stubGlobal("WebSocket", FakeSocket);
	vi.stubGlobal("location", { protocol: "http:", host: "agent.test" });
	vi.stubGlobal("document", { fullscreenElement: null });
	const unsubscribe = chat.subscribe(() => undefined);
	const socket = FakeSocket.all.at(-1);
	if (socket === undefined) throw new Error("The chat store opened no socket");
	return { socket, unsubscribe };
}

const view = { conversation: { id: 1 }, entries: [], before: 5, docs: {} };

describe("chat store", () => {
	it("ignores a socket that opens or speaks after sign-out", () => {
		const { socket, unsubscribe } = connectChat();
		unsubscribe();
		socket.open();
		socket.frame({
			type: "state",
			approvals: [{ id: "a1", tool: "send_email", arguments: "{}", expiresAt: 0 }],
			setups: [],
			cards: [],
		});
		expect(chat.get()).toMatchObject({ status: "connecting", approvals: [] });
	});

	it("drops an earlier page that lands after sign-out", async () => {
		const calls = fakeFetch();
		const { socket, unsubscribe } = connectChat();
		socket.open();
		socket.frame({ type: "view", view });
		const loading = chat.loadEarlier();
		await vi.waitFor(() => expect(calls).toHaveLength(1));
		unsubscribe();
		calls[0]?.resolve(json({ entries: [], more: false }));
		await loading;
		expect(chat.get().view).toBeUndefined();
	});

	it("skips unreadable frames and ops that arrive before any view", () => {
		const { socket, unsubscribe } = connectChat();
		try {
			socket.open();
			socket.frame("not json");
			socket.frame({ type: "ops", ops: [] });
			expect(chat.get()).toMatchObject({ status: "open" });
			expect(chat.get().view).toBeUndefined();
		} finally {
			unsubscribe();
		}
	});

	it("sends one decision per approval tapped while offline, the last tap winning", () => {
		const { socket, unsubscribe } = connectChat();
		try {
			chat.decide("a1", true);
			chat.decide("a1", false);
			socket.open();
			expect(socket.sent.map((frame) => JSON.parse(frame))).toEqual([
				{ type: "decide", approvalId: "a1", allow: false },
			]);
		} finally {
			unsubscribe();
		}
	});

	it("replays a sent decision after a drop until a state frame no longer lists it", () => {
		vi.useFakeTimers();
		const { socket, unsubscribe } = connectChat();
		const card = { id: "a1", tool: "send_email", arguments: "{}", expiresAt: 0 };
		const decided = (each: FakeSocket) => each.sent.map((frame) => JSON.parse(frame));
		try {
			socket.open();
			socket.frame({ type: "state", approvals: [card], setups: [], cards: [] });
			chat.decide("a1", true);
			expect(decided(socket)).toEqual([{ type: "decide", approvalId: "a1", allow: true }]);
			socket.onclose?.({ code: 1006 });
			vi.runOnlyPendingTimers();
			const second = FakeSocket.all.at(-1);
			if (second === undefined || second === socket) throw new Error("The chat store did not reconnect");
			second.open();
			expect(decided(second)).toEqual([{ type: "decide", approvalId: "a1", allow: true }]);
			second.frame({ type: "state", approvals: [card], setups: [], cards: [] });
			second.frame({ type: "state", approvals: [], setups: [], cards: [] });
			second.onclose?.({ code: 1006 });
			vi.runOnlyPendingTimers();
			const third = FakeSocket.all.at(-1);
			third?.open();
			expect(third === undefined ? undefined : decided(third)).toEqual([]);
		} finally {
			unsubscribe();
			vi.useRealTimers();
		}
	});

	it("closes the live browser viewer when the session ends", () => {
		const { unsubscribe } = connectChat();
		viewer.set({ kind: "lost", why: "Gone", taskId: "t1", mode: "watch", full: false });
		unsubscribe();
		expect(viewer.get()).toEqual({ kind: "closed" });
	});
});

const wire = (frame: unknown): ServerFrame => JSON.parse(JSON.stringify(frame));
const entry = (id: number, inbound?: string): EntryRecord =>
	JSON.parse(
		JSON.stringify({
			id,
			conversationId: 1,
			kind: "pi.user",
			...(inbound === undefined ? {} : { data: { inbound } }),
		}),
	);
const viewFrame = (entries: unknown[], before?: number) =>
	wire({ type: "view", view: { conversation: { id: 1 }, entries, docs: {}, ...(before ? { before } : {}) } });
const idsOf = (update: ReturnType<ReturnType<typeof createChatMirror>["receive"]>) =>
	update?.view?.items.map((item) =>
		item.kind === "entry"
			? item.entry.id
			: item.kind === "gap"
				? `gap ${item.after}-${item.upTo}`
				: item.kind,
	);

describe("chat mirror", () => {
	it("merges a view and then its ops, and resumes after the newest entry", () => {
		const mirror = createChatMirror(async () => ({ items: [] }));
		expect(mirror.resumeFrom()).toBeUndefined();
		expect(idsOf(mirror.receive(viewFrame([entry(1)])))).toEqual([1]);
		expect(idsOf(mirror.receive(wire({ type: "ops", ops: [["p", ["entries"], 1, 0, [entry(2)]]] })))).toEqual(
			[1, 2],
		);
		expect(mirror.resumeFrom()).toBe(3);
	});

	it("ignores ops until a view arrives", () => {
		const mirror = createChatMirror(async () => ({ items: [] }));
		expect(mirror.receive(wire({ type: "ops", ops: [] }))).toBeUndefined();
	});

	it("keeps an unsent message in the outbox until the transcript places it", () => {
		const mirror = createChatMirror(async () => ({ items: [] }));
		expect(mirror.queueText("m1", "hi")).toEqual({ type: "send", id: "m1", text: "hi" });
		mirror.queueText("m2", "there");
		expect(mirror.receive(viewFrame([entry(1, "web:m1")]))?.outbox).toEqual([{ id: "m2", text: "there" }]);
		expect(mirror.pendingFrames()).toEqual([{ type: "send", id: "m2", text: "there" }]);
	});

	it("fills a gap left by a reconnect window from the loader", async () => {
		const asked: unknown[] = [];
		const mirror = createChatMirror(async (query) => {
			asked.push(query);
			return { items: query.order === "ascending" ? [entry(4), entry(5)] : [entry(5), entry(4)] };
		});
		mirror.receive(viewFrame([entry(1), entry(2)]));
		const after = mirror.receive(viewFrame([entry(8), entry(9)], 7));
		expect(idsOf(after)).toEqual([1, 2, "gap 2-8", 8, 9]);
		const gap = after?.view?.items.find((item) => item.kind === "gap");
		if (gap?.kind !== "gap") throw new Error("No gap after the reconnect window");
		const filled = await mirror.fillGap(gap);
		expect(asked).toHaveLength(1);
		expect(filled.items.flatMap((item) => (item.kind === "entry" ? [item.entry.id] : []))).toEqual([
			1, 2, 4, 5, 8, 9,
		]);
	});

	it("loads nothing earlier before the first view", async () => {
		const mirror = createChatMirror(async () => {
			throw new Error("No page before a view");
		});
		await expect(mirror.loadEarlier()).resolves.toBeUndefined();
	});

	it("replays a decision, the last tap winning, until a state frame drops it", () => {
		const mirror = createChatMirror(async () => ({ items: [] }));
		const card = { id: "a1", tool: "send_email", arguments: "{}", expiresAt: 0 };
		mirror.queueDecision("a1", true);
		expect(mirror.queueDecision("a1", false)).toEqual({ type: "decide", approvalId: "a1", allow: false });
		mirror.receive(wire({ type: "state", approvals: [card], setups: [], cards: [] }));
		expect(mirror.pendingFrames()).toEqual([{ type: "decide", approvalId: "a1", allow: false }]);
		expect(mirror.receive(wire({ type: "state", approvals: [], setups: [], cards: [] }))).toEqual({
			approvals: [],
			setups: [],
			cards: [],
		});
		expect(mirror.pendingFrames()).toEqual([]);
	});
});

describe("live activity", () => {
	it("treats empty thinking and nameless tool calls as nothing to show", () => {
		const live = liveOf({
			run: {},
			generation: {
				message: {
					content: [
						{ type: "thinking", thinking: "" },
						{ type: "toolCall", name: "" },
					],
				},
			},
		});
		expect(live.thinking).toBeUndefined();
		expect(live.tools).toEqual([]);
	});

	it("reads running and parked tools from the tool slots, not the finished model message", () => {
		const live = liveOf({
			run: {},
			generation: {
				message: {
					content: [
						{ type: "toolCall", id: "t1", name: "run_browser", arguments: {} },
						{ type: "toolCall", id: "t4", name: "web_search", arguments: {} },
					],
				},
			},
			tools: [
				{ callId: "t1", name: "run_browser", status: "sleeping" },
				{ callId: "t2", name: "send_email", status: "running" },
				{ callId: "t3", name: "memory", status: "done" },
			],
		});
		expect(live.tools).toEqual([
			{ callId: "t1", name: "run_browser", parked: true },
			{ callId: "t2", name: "send_email", parked: false },
			{ callId: "t4", name: "web_search", parked: false },
		]);
	});

	it("exposes a model retry, drops an aborted run's failure, and ignores a malformed doc", () => {
		expect(liveOf({ run: {}, generation: { attempt: 2, retry: { at: 5, error: "429" } } }).retry).toEqual({
			at: 5,
			error: "429",
		});
		expect(liveOf({ runFailure: { reason: "aborted", detail: "Stopped" } }).failure).toBeUndefined();
		expect(liveOf({ runFailure: { reason: "faulted" } }).failure).toBe("No answer: faulted");
		expect(liveOf({ run: {}, tools: "broken" })).toMatchObject({ running: false, tools: [] });
	});
});
