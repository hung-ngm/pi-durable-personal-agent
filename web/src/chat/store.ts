import type { EntryLoader, TranscriptView } from "@earendil-works/pi-durable";
import { type ClientFrame, type EntryPage, MAX_TEXT, type ServerFrame } from "../../../shared/contracts";
import { closeViewer, syncCards } from "../browser/live-view";
import { type Store, store } from "../lib/store";
import { type ChatMirror, createChatMirror, type Gap, type Mirrored } from "./mirror";

export type { Gap, Outgoing } from "./mirror";
export type Status = "connecting" | "open" | "offline";
export type ChatState = Mirrored & { status: Status };

type Session = { mirror: ChatMirror; send(frame: ClientFrame): void };

const load: EntryLoader = async (query) => {
	const params = new URLSearchParams({ order: query.order ?? "descending" });
	if (query.minEntryId !== undefined) params.set("min", String(query.minEntryId));
	if (query.maxEntryId !== undefined) params.set("max", String(query.maxEntryId));
	const response = await fetch(`/api/chat/entries?${params}`);
	if (!response.ok) throw new Error(`Loading entries failed: ${response.status}`);
	const page: EntryPage = await response.json();
	return page.more ? { items: page.entries, next: {} } : { items: page.entries };
};

const initial: ChatState = { status: "connecting", approvals: [], setups: [], outbox: [] };

let session: Session | undefined;

const state = store<ChatState>(initial, (self) => {
	const mirror = createChatMirror(load);
	let socket: WebSocket | undefined;
	let retry = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let stopped = false;
	const patch = (next: Partial<ChatState>) => self.set({ ...self.get(), ...next });
	const live: Session = {
		mirror,
		send(frame) {
			if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
		},
	};
	session = live;
	const connect = () => {
		patch({ status: "connecting" });
		const from = mirror.resumeFrom();
		const query = from === undefined ? "" : `?from=${from}`;
		const ws = new WebSocket(
			`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/chat${query}`,
		);
		socket = ws;
		ws.onopen = () => {
			if (stopped) return;
			retry = 0;
			patch({ status: "open" });
			for (const frame of mirror.pendingFrames()) live.send(frame);
		};
		ws.onmessage = (event) => {
			if (stopped) return;
			const frame = frameOf(event.data);
			const update = frame === undefined ? undefined : mirror.receive(frame);
			if (update === undefined) return;
			const before = self.get().cards;
			patch(update);
			if (update.cards !== undefined) syncCards(before, update.cards);
		};
		ws.onclose = (event) => {
			if (stopped) return;
			if (event.code === 1003) mirror.dropOutbox();
			patch({ status: "offline", outbox: mirror.outbox() });
			timer = setTimeout(connect, Math.min(10_000, 500 * 2 ** retry++));
		};
	};
	connect();
	return () => {
		stopped = true;
		clearTimeout(timer);
		socket?.close();
		if (session === live) session = undefined;
		closeViewer();
		self.set(initial);
	};
});

export const chat = {
	get: state.get,
	subscribe: state.subscribe,
	sendText(text: string): void {
		if (session === undefined || text.trim() === "" || text.length > MAX_TEXT) return;
		const frame = session.mirror.queueText(crypto.randomUUID(), text);
		state.set({ ...state.get(), outbox: session.mirror.outbox() });
		session.send(frame);
	},
	async loadEarlier(): Promise<void> {
		const current = session;
		showView(current, await current?.mirror.loadEarlier());
	},
	async fillGap(gap: Gap): Promise<void> {
		const current = session;
		showView(current, await current?.mirror.fillGap(gap));
	},
	decide(approvalId: string, allow: boolean): void {
		session?.send(session.mirror.queueDecision(approvalId, allow));
	},
};

export const chatStatus: Store<Status> = {
	get: () => state.get().status,
	subscribe: state.subscribe,
};

function showView(from: Session | undefined, view: TranscriptView | undefined): void {
	if (from !== undefined && from === session && view !== undefined && view !== state.get().view)
		state.set({ ...state.get(), view });
}

function frameOf(data: unknown): ServerFrame | undefined {
	try {
		return JSON.parse(String(data));
	} catch {
		return undefined;
	}
}
