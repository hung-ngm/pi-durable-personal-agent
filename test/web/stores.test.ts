import { viewer } from "@web/browser/live-view";
import { liveOf } from "@web/chat/rows";
import { chat } from "@web/chat/store";
import { query } from "@web/lib/store";
import { afterEach, describe, expect, it, vi } from "vitest";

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
			type: "approvals",
			approvals: [{ id: "a1", tool: "send_email", arguments: "{}", expiresAt: 0 }],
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

	it("closes the live browser viewer when the session ends", () => {
		const { unsubscribe } = connectChat();
		viewer.set({ kind: "lost", why: "Gone", taskId: "t1", mode: "watch", full: false });
		unsubscribe();
		expect(viewer.get()).toEqual({ kind: "closed" });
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
});
