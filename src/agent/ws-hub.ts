import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { WatchHandle } from "@earendil-works/chord/watch";
import type { Conversation, ConversationView, ConversationWindow } from "@earendil-works/pi-durable";
import { parseFrom, serverFrame } from "../channels/web-socket";
import type { Db } from "./core/db";
import { pendingApprovals } from "./domains/approvals/approvals";
import { card } from "./domains/approvals/notices";
import { browserCards } from "./domains/browser/tasks";
import { pendingSetups } from "./domains/vault/setups";

const context = BACKGROUND_CONTEXT;

async function stateFrame(db: Db, now: number): Promise<string> {
	const [approvals, setups, cards] = await Promise.all([
		pendingApprovals(db),
		pendingSetups(db, "web"),
		browserCards(db),
	]);
	const open = approvals.filter((approval) => approval.expiresAt > now).map(card);
	return serverFrame({ type: "state", approvals: open, setups, cards });
}

function sendView(socket: WebSocket, frame: string, view: ConversationView): void {
	socket.send(frame);
	const newest = view.entries.at(-1)?.id ?? view.before;
	if (newest !== undefined) socket.serializeAttachment(String(newest + 1));
}

function savedCursor(socket: WebSocket): ConversationWindow {
	const saved: unknown = socket.deserializeAttachment();
	return typeof saved === "string" ? (parseFrom(new URLSearchParams({ from: saved })) ?? {}) : {};
}

export function webSocketHub(ctx: DurableObjectState, db: Db, main: Conversation, now: () => number) {
	const watches = new Map<WebSocket, WatchHandle<ConversationView>>();
	let lastStateFrame: string | undefined;

	const unwatch = async (socket: WebSocket): Promise<void> => {
		const watch = watches.get(socket);
		watches.delete(socket);
		await watch?.stop();
	};

	const accept = async (
		socket: WebSocket,
		window: ConversationWindow = savedCursor(socket),
	): Promise<void> => {
		await unwatch(socket);
		const watch = await main.watch(context, window);
		watches.set(socket, watch);
		void watch.closed.then((end) => {
			if (end.kind === "stopped" || end.kind === "aborted" || watches.get(socket) !== watch) return;
			watches.delete(socket);
			if (socket.readyState === WebSocket.OPEN) socket.close(1011, "Lost session watch");
		});
		try {
			const state = await stateFrame(db, now());
			sendView(socket, serverFrame({ type: "view", view: watch.value }), watch.value);
			socket.send(state);
			lastStateFrame = undefined;
		} catch {
			await unwatch(socket);
			return;
		}
		watch.start(async (call) => {
			if (call.kind !== "value") return;
			try {
				sendView(socket, serverFrame({ type: "ops", ops: call.ops }), call.value);
			} catch {
				await unwatch(socket);
			}
		});
	};

	const sync = async (): Promise<void> => {
		if (ctx.getWebSockets().length === 0) {
			lastStateFrame = undefined;
			return;
		}
		const frame = await stateFrame(db, now());
		if (frame === lastStateFrame) return;
		lastStateFrame = frame;
		for (const socket of ctx.getWebSockets()) {
			try {
				socket.send(frame);
			} catch {
				await unwatch(socket);
			}
		}
	};

	return { accept, unwatch, sync };
}

export type WebSocketHub = ReturnType<typeof webSocketHub>;
