import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { WatchHandle } from "@earendil-works/chord/watch";
import { type Conversation, type ConversationView, defineDoc, Harness } from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { telegramClient } from "../channels/telegram";
import { parseClientFrame, serverFrame } from "../channels/web-socket";
import { HEARTBEAT_MS, nextAlarm } from "./alarm";
import { buildRegistry, gatewayModels, type ModelAccess } from "./harness";
import { type Inbound, MESSAGE_ENTRY, modelText } from "./intake";
import { type ReplyTask, replyTask } from "./reply";

const context = BACKGROUND_CONTEXT;

const ADMITTED_LIMIT = 2_000;

const AdmittedInbound = defineDoc<{ seen: string[] }>({
	kind: "app.admitted",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ seen: [] }),
	checkpointWhen: () => false,
});

/** All state for one user: the Pi harness, its conversations, and the sockets watching them. */
export class UserAgent extends DurableObject<Env> {
	#harness!: Harness;
	#main!: Conversation;
	#reply!: ReplyTask;
	readonly #watches = new Map<WebSocket, WatchHandle<ConversationView>>();

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		void ctx.blockConcurrencyWhile(() => this.#open());
	}

	/** The models Pi calls. Tests override it with Pi's faux provider. */
	protected modelAccess(): ModelAccess {
		return gatewayModels(this.env);
	}

	async #open(): Promise<void> {
		// A fallback before anything can throw, so an object whose open fails is started again.
		const fallback = Date.now() + HEARTBEAT_MS;
		const current = await this.ctx.storage.getAlarm();
		if (current === null || current > fallback) await this.ctx.storage.setAlarm(fallback);

		const { models, model, thinkingLevel } = this.modelAccess();
		this.#reply = replyTask(telegramClient(this.env.TELEGRAM_BOT_TOKEN).channel);
		this.#harness = await Harness.open(
			await openDurableObjectSqliteStorage(this.ctx.storage, { prefix: "pi_" }),
			{
				models,
				registry: buildRegistry({ reply: this.#reply }),
				onWake: () => void this.#arm(false).catch(() => this.ctx.abort("Alarm write failed")),
			},
			context,
		);
		void this.#harness.closed.then((end) => {
			if (end.kind === "failed") this.ctx.abort("Harness failed");
		});
		this.#main = await this.#harness.root(context, { agent: { model, thinkingLevel } });
		const stored = await this.#main.agent(context);
		if (
			stored.model?.provider !== model.provider ||
			stored.model.modelId !== model.modelId ||
			stored.thinkingLevel !== thinkingLevel
		) {
			await this.#main.configure({ model, thinkingLevel }, context);
		}
		await this.#arm(false);
		this.#harness.resume();
		for (const socket of this.ctx.getWebSockets()) await this.#watch(socket);
	}

	/**
	 * Set the one alarm from current state. `active` forces the heartbeat before a call that can start work, so an
	 * instance that dies right after the commit is still woken.
	 */
	#arm(active: boolean): Promise<void> {
		const wake = this.#harness.wake();
		const at = nextAlarm(Date.now(), { ...wake, active: active || wake.active });
		return at === undefined ? this.ctx.storage.deleteAlarm() : this.ctx.storage.setAlarm(at);
	}

	override async alarm(): Promise<void> {
		await this.#arm(true);
		this.#harness.resume();
		await this.#arm(false);
	}

	async receive(inbound: Inbound): Promise<void> {
		await this.#arm(true);
		if (inbound.channel === "web") {
			await this.#main.submit(
				{
					type: "input",
					content: inbound.text,
					requestId: inbound.id,
					entry: { kind: MESSAGE_ENTRY, data: { inbound: inbound.id, channel: inbound.channel } },
				},
				context,
			);
			return;
		}
		await this.#main.commit(async (tx) => {
			const admitted = await tx.doc(AdmittedInbound, this.#main.id);
			if (admitted.seen.includes(inbound.id)) return;
			admitted.seen.push(inbound.id);
			admitted.seen.splice(0, admitted.seen.length - ADMITTED_LIMIT);
			await tx.createTask(
				this.#reply,
				{ inbound: inbound.id, chatId: inbound.chatId, content: modelText(inbound) },
				{ ownership: { kind: "conversation" }, background: true },
			);
		}, context);
	}

	override async fetch(request: Request): Promise<Response> {
		if (request.headers.get("Upgrade") !== "websocket")
			return new Response("Expected a WebSocket", { status: 426 });
		const { 0: client, 1: server } = new WebSocketPair();
		this.ctx.acceptWebSocket(server);
		await this.#watch(server);
		return new Response(null, { status: 101, webSocket: client });
	}

	override async webSocketMessage(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
		const inbound = parseClientFrame(data);
		if (inbound === null) {
			socket.close(1003, "Malformed frame");
			return;
		}
		await this.receive(inbound);
	}

	override async webSocketClose(socket: WebSocket): Promise<void> {
		await this.#unwatch(socket);
	}

	override async webSocketError(socket: WebSocket): Promise<void> {
		await this.#unwatch(socket);
	}

	/** Send the current view, then each change. Watches live in memory, so `#open` re-watches every socket. */
	async #watch(socket: WebSocket): Promise<void> {
		const watch = await this.#main.watch(context);
		this.#watches.set(socket, watch);
		socket.send(serverFrame({ type: "view", view: watch.value }));
		watch.start(async (call) => {
			if (call.kind !== "value") return;
			try {
				socket.send(serverFrame({ type: "ops", ops: call.ops }));
			} catch {
				await this.#unwatch(socket);
			}
		});
	}

	async #unwatch(socket: WebSocket): Promise<void> {
		const watch = this.#watches.get(socket);
		this.#watches.delete(socket);
		await watch?.stop();
	}
}
