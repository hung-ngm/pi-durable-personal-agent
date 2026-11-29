import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { applyImmutable } from "@earendil-works/chord/delta";
import {
	ConversationTranscript,
	type ConversationView,
	type EntryLoader,
	type EntryRecord,
	type TranscriptItem,
	type TranscriptView,
} from "@earendil-works/pi-durable";
import {
	type ApprovalCard,
	type BrowserCard,
	type ClientFrame,
	type EntryPage,
	MAX_TEXT,
	type ServerFrame,
	type VaultSetup,
} from "../../../shared/contracts";
import { closeViewer, syncCards } from "../browser/live-view";
import { type Store, store } from "../lib/store";

export type Status = "connecting" | "open" | "offline";
export type Outgoing = { id: string; text: string };
export type ChatState = {
	status: Status;
	view?: TranscriptView;
	approvals: ApprovalCard[];
	setups: VaultSetup[];
	outbox: Outgoing[];
	cards?: BrowserCard[];
};

export type Gap = Extract<TranscriptItem, { kind: "gap" }>;

const load: EntryLoader = async (query) => {
	const params = new URLSearchParams({ order: query.order ?? "descending" });
	if (query.minEntryId !== undefined) params.set("min", String(query.minEntryId));
	if (query.maxEntryId !== undefined) params.set("max", String(query.maxEntryId));
	const response = await fetch(`/api/chat/entries?${params}`);
	if (!response.ok) throw new Error(`Loading entries failed: ${response.status}`);
	const page: EntryPage = await response.json();
	return page.more ? { items: page.entries, next: {} } : { items: page.entries };
};

let transcript = new ConversationTranscript(load);
let latest: ConversationView | undefined;
let socket: WebSocket | undefined;
const decisions = new Map<string, boolean>();

const initial: ChatState = { status: "connecting", approvals: [], setups: [], outbox: [] };

const state = store<ChatState>(initial, (self) => {
	let retry = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let stopped = false;
	const patch = (next: Partial<ChatState>) => self.set({ ...self.get(), ...next });
	const connect = () => {
		patch({ status: "connecting" });
		const from = transcript.resume?.from;
		const query = from === undefined ? "" : `?from=${from}`;
		const ws = new WebSocket(
			`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/chat${query}`,
		);
		socket = ws;
		ws.onopen = () => {
			if (stopped) return;
			retry = 0;
			patch({ status: "open" });
			for (const message of self.get().outbox) ws.send(outgoing(message));
			for (const [approvalId, allow] of decisions) ws.send(decision(approvalId, allow));
			decisions.clear();
		};
		ws.onmessage = (event) => {
			if (stopped) return;
			const message = frameOf(event.data);
			if (message === undefined) return;
			if (message.type === "approvals") patch({ approvals: message.approvals });
			else if (message.type === "setups") patch({ setups: message.setups });
			else if (message.type === "browser") {
				const before = self.get().cards ?? message.cards.filter((card) => card.state !== "waiting");
				patch({ cards: message.cards });
				syncCards(before, message.cards);
			} else if (message.type === "view" || latest !== undefined) {
				latest = message.type === "view" ? message.view : applyImmutable(latest, message.ops);
				const view = transcript.merge(latest);
				patch({ view, outbox: unplaced(self.get().outbox, view) });
			}
		};
		ws.onclose = (event) => {
			if (stopped) return;
			patch(event.code === 1003 ? { status: "offline", outbox: [] } : { status: "offline" });
			timer = setTimeout(connect, Math.min(10_000, 500 * 2 ** retry++));
		};
	};
	connect();
	return () => {
		stopped = true;
		clearTimeout(timer);
		socket?.close();
		socket = undefined;
		transcript = new ConversationTranscript(load);
		latest = undefined;
		decisions.clear();
		closeViewer();
		self.set(initial);
	};
});

export const chat = {
	get: state.get,
	subscribe: state.subscribe,
	sendText(text: string): void {
		if (text.trim() === "" || text.length > MAX_TEXT) return;
		const message = { id: crypto.randomUUID(), text };
		state.set({ ...state.get(), outbox: [...state.get().outbox, message] });
		if (socket?.readyState === WebSocket.OPEN) socket.send(outgoing(message));
	},
	async loadEarlier(): Promise<void> {
		if (latest === undefined) return;
		const current = transcript;
		showView(current, await current.loadEarlier(BACKGROUND_CONTEXT));
	},
	async fillGap(gap: Gap): Promise<void> {
		const current = transcript;
		showView(current, await current.fillGap(gap, BACKGROUND_CONTEXT));
	},
	decide(approvalId: string, allow: boolean): void {
		if (socket?.readyState === WebSocket.OPEN) socket.send(decision(approvalId, allow));
		else decisions.set(approvalId, allow);
	},
};

export const chatStatus: Store<Status> = {
	get: () => state.get().status,
	subscribe: state.subscribe,
};

function showView(from: ConversationTranscript, view: TranscriptView): void {
	if (from === transcript && view !== state.get().view) state.set({ ...state.get(), view });
}

function frameOf(data: unknown): ServerFrame | undefined {
	try {
		return JSON.parse(String(data));
	} catch {
		return undefined;
	}
}

function decision(approvalId: string, allow: boolean): string {
	return JSON.stringify({ type: "decide", approvalId, allow } satisfies ClientFrame);
}

export function inboundOf(entry: EntryRecord): string | undefined {
	const data = entry.data;
	return typeof data === "object" && data !== null && !Array.isArray(data) && typeof data.inbound === "string"
		? data.inbound
		: undefined;
}

function unplaced(outbox: Outgoing[], view: TranscriptView): Outgoing[] {
	const placed = new Set(
		view.items.map((item) => (item.kind === "entry" ? inboundOf(item.entry) : undefined)),
	);
	const waiting = outbox.filter((message) => !placed.has(`web:${message.id}`));
	return waiting.length === outbox.length ? outbox : waiting;
}

function outgoing(message: Outgoing): string {
	return JSON.stringify({ type: "send", id: message.id, text: message.text } satisfies ClientFrame);
}
