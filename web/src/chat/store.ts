import type { TranscriptView } from "@earendil-works/pi-durable";
import { type ClientFrame, MAX_TEXT, type ServerFrame } from "../../../shared/contracts";
import { closeViewer, syncCards } from "../browser/live-view";
import { chatSocketUrl, loadEntries } from "../lib/api";
import { type Store, store } from "../lib/store";
import { type ChatMirror, createChatMirror, type Gap, type Mirrored } from "./mirror";

export type { Gap, Outgoing } from "./mirror";
export type Status = "connecting" | "open" | "offline";
export type ChatState = Mirrored & { status: Status };

type Session = { mirror: ChatMirror; send(frame: ClientFrame): void };

const initial: ChatState = { status: "connecting", approvals: [], setups: [], outbox: [] };

let session: Session | undefined;

const state = store<ChatState>(initial, (self) => {
	const mirror = createChatMirror(loadEntries);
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
		const ws = new WebSocket(chatSocketUrl(mirror.resumeFrom()));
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
