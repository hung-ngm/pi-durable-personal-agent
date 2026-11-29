import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { WatchHandle } from "@earendil-works/chord/watch";
import type { Conversation, ConversationView, ConversationWindow } from "@earendil-works/pi-durable";
import { parseFrom, serverFrame } from "../channels/web-socket";
import { pendingApprovals } from "./approvals/approvals";
import { card } from "./approvals/notices";
import { browserCards } from "./browser/tasks";
import type { Db } from "./db";
import { pendingSetups } from "./vault/setups";

const context = BACKGROUND_CONTEXT;

const FRAMES = {
	approvals: async (db: Db, now: number) => {
		const open = (await pendingApprovals(db)).filter((approval) => approval.expiresAt > now);
		return serverFrame({ type: "approvals", approvals: open.map(card) });
	},
	setups: async (db: Db) => serverFrame({ type: "setups", setups: await pendingSetups(db, "web") }),
	browser: async (db: Db) => serverFrame({ type: "browser", cards: await browserCards(db) }),
} satisfies Record<string, (db: Db, now: number) => Promise<string>>;

export type Frame = keyof typeof FRAMES;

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
	let lastBrowserFrame: string | undefined;
	const build = (frame: Frame) => FRAMES[frame](db, now());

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
			const frames = await Promise.all([build("approvals"), build("setups"), build("browser")]);
			sendView(socket, serverFrame({ type: "view", view: watch.value }), watch.value);
			for (const frame of frames) socket.send(frame);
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

	const broadcast = async (kind: Frame): Promise<void> => {
		if (ctx.getWebSockets().length === 0) {
			if (kind === "browser") lastBrowserFrame = undefined;
			return;
		}
		const frame = await build(kind);
		if (kind === "browser") {
			if (frame === lastBrowserFrame) return;
			lastBrowserFrame = frame;
		}
		for (const socket of ctx.getWebSockets()) {
			try {
				socket.send(frame);
			} catch {
				await unwatch(socket);
			}
		}
	};

	return { accept, unwatch, broadcast };
}

export type WebSocketHub = ReturnType<typeof webSocketHub>;
