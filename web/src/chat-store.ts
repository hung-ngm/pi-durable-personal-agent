import { applyImmutable } from "@earendil-works/chord/delta";
import type { ConversationView, EntryRecord } from "@earendil-works/pi-durable";
import type { BrowserCard } from "../../src/agent/browser/tasks";
import type { VaultSetup } from "../../src/agent/vault/types";
import type { ApprovalCard, ClientFrame, ServerFrame } from "../../src/channels/web-socket";
import { syncCards } from "./live-view";
import { store } from "./store";

export type Status = "connecting" | "open" | "offline";
export type Outgoing = { id: string; text: string };
export type ChatState = {
	status: Status;
	view?: ConversationView;
	approvals: ApprovalCard[];
	setups: VaultSetup[];
	outbox: Outgoing[];
	cards?: BrowserCard[];
};

let socket: WebSocket | undefined;

const state = store<ChatState>({ status: "connecting", approvals: [], setups: [], outbox: [] }, (self) => {
	let retry = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let stopped = false;
	const patch = (next: Partial<ChatState>) => self.set({ ...self.get(), ...next });
	const connect = () => {
		patch({ status: "connecting" });
		const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/chat`);
		socket = ws;
		ws.onopen = () => {
			retry = 0;
			patch({ status: "open" });
			for (const message of self.get().outbox) ws.send(outgoing(message));
		};
		ws.onmessage = (event) => {
			const message: ServerFrame = JSON.parse(String(event.data));
			if (message.type === "approvals") patch({ approvals: message.approvals });
			else if (message.type === "setups") patch({ setups: message.setups });
			else if (message.type === "browser") {
				const before = self.get().cards;
				patch({ cards: message.cards });
				if (before !== undefined) syncCards(before, message.cards);
			} else {
				const view = message.type === "view" ? message.view : applyImmutable(self.get().view, message.ops);
				patch({ view, outbox: unplaced(self.get().outbox, view) });
			}
		};
		ws.onclose = () => {
			if (stopped) return;
			patch({ status: "offline" });
			timer = setTimeout(connect, Math.min(10_000, 500 * 2 ** retry++));
		};
	};
	connect();
	return () => {
		stopped = true;
		clearTimeout(timer);
		socket?.close();
		socket = undefined;
	};
});

export const chat = {
	get: state.get,
	subscribe: state.subscribe,
	sendText(text: string): void {
		const message = { id: crypto.randomUUID(), text };
		state.set({ ...state.get(), outbox: [...state.get().outbox, message] });
		if (socket?.readyState === WebSocket.OPEN) socket.send(outgoing(message));
	},
	decide(approvalId: string, allow: boolean): void {
		const decision: ClientFrame = { type: "decide", approvalId, allow };
		socket?.send(JSON.stringify(decision));
	},
};

export function followLog(log: HTMLDivElement | null): (() => void) | undefined {
	if (log === null) return undefined;
	return state.subscribe(() => requestAnimationFrame(() => log.scrollTo({ top: log.scrollHeight })));
}

export function inboundOf(entry: EntryRecord): string | undefined {
	const data = entry.data;
	return typeof data === "object" && data !== null && !Array.isArray(data) && typeof data.inbound === "string"
		? data.inbound
		: undefined;
}

function unplaced(outbox: Outgoing[], view: ConversationView | undefined): Outgoing[] {
	const placed = new Set((view?.entries ?? []).map(inboundOf));
	const waiting = outbox.filter((message) => !placed.has(`web:${message.id}`));
	return waiting.length === outbox.length ? outbox : waiting;
}

function outgoing(message: Outgoing): string {
	return JSON.stringify({ type: "send", id: message.id, text: message.text } satisfies ClientFrame);
}
