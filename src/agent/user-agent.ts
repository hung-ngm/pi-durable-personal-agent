import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { WatchHandle } from "@earendil-works/chord/watch";
import {
	type Conversation,
	type ConversationView,
	defineDoc,
	Harness,
	type Tx,
	type Wake,
} from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { telegramClient } from "../channels/telegram";
import { parseClientFrame, serverFrame } from "../channels/web-socket";
import { type Actor, signalAs } from "./actor";
import { HEARTBEAT_MS, nextAlarm } from "./alarm";
import { type Db, openDb } from "./db";
import { type AgentDeps, buildRegistry, gatewayModels, type ModelAccess, type SendOutcome } from "./harness";
import { type Inbound, MESSAGE_ENTRY, modelText } from "./intake";
import { type PersonalInfo, updatePersonalInfo } from "./memory/personal-info";
import { addFact, type FactResult, forgetFact, replaceFact } from "./memory/profile";
import { type Memory, readMemory } from "./memory/recall";
import {
	type ForgetWorkstreamInput,
	type ForgetWorkstreamResult,
	forgetWorkstream,
	type SaveWorkstreamInput,
	type SaveWorkstreamResult,
	saveWorkstream,
} from "./memory/workstreams";
import type { Mode } from "./modes";
import { type ReplyInput, type ReplyTask, replyTask } from "./reply";
import { questionAnsweredBy } from "./routines/questions";
import {
	claimRunsToStart,
	conversationOf,
	keepFirstConversation,
	listRoutines,
	markStarted,
	nextDueAt,
	type Routine,
	recordOutcome,
	runRequestId,
} from "./routines/routines";
import { Answer } from "./tools/owner";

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

export class UserAgent extends DurableObject<Env> {
	#harness!: Harness;
	#main!: Conversation;
	#reply!: ReplyTask;
	#db!: Db;
	#access!: ModelAccess;
	#toolsFor!: ReturnType<typeof buildRegistry>["toolsFor"];
	readonly #watches = new Map<WebSocket, WatchHandle<ConversationView>>();

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		void ctx.blockConcurrencyWhile(() => this.#open());
	}

	protected modelAccess(): ModelAccess {
		return gatewayModels(this.env);
	}

	protected now(): number {
		return Date.now();
	}

	get #ownerId(): string {
		return this.ctx.id.name ?? "";
	}

	async #retryOpenOnFailure(): Promise<void> {
		const retryAt = Date.now() + HEARTBEAT_MS;
		const current = await this.ctx.storage.getAlarm();
		if (current === null || current > retryAt) await this.ctx.storage.setAlarm(retryAt);
	}

	async #open(): Promise<void> {
		await this.#retryOpenOnFailure();
		this.#db = await openDb(this.ctx.storage);
		this.#access = this.modelAccess();
		const { models, model, thinkingLevel } = this.#access;
		const telegram = telegramClient(this.env.TELEGRAM_BOT_TOKEN).channel;
		this.#reply = replyTask(telegram, (run, succeeded) =>
			recordOutcome(this.#db, run, succeeded, this.now()),
		);
		const deps: AgentDeps = {
			db: this.#db,
			now: () => this.now(),
			reply: this.#reply,
			sendToOwner: (text) => this.#sendToOwner(text),
			routinesChanged: () => this.#arm(),
		};
		const { registry, toolsFor } = buildRegistry(deps);
		this.#toolsFor = toolsFor;
		this.#harness = await Harness.open(
			await openDurableObjectSqliteStorage(this.ctx.storage, { prefix: "pi_" }),
			{
				models,
				registry,
				onWake: (wake) => void this.#arm({ wake }).catch(() => this.ctx.abort("Alarm write failed")),
			},
			context,
		);
		void this.#harness.closed.then((end) => {
			if (end.kind === "failed") this.ctx.abort("Harness failed");
		});
		this.#main = await this.#harness.root(context, { agent: { model, thinkingLevel } });
		await this.#applyMode(this.#main, "chat");
		await this.#arm();
		this.#harness.resume();
		for (const socket of this.ctx.getWebSockets()) await this.#watch(socket);
	}

	async #arm({
		beforeWork = false,
		wake = this.#harness.wake(),
	}: {
		beforeWork?: boolean;
		wake?: Wake;
	} = {}) {
		const at = nextAlarm(
			Date.now(),
			{ ...wake, active: beforeWork || wake.active },
			await nextDueAt(this.#db),
		);
		return at === undefined ? this.ctx.storage.deleteAlarm() : this.ctx.storage.setAlarm(at);
	}

	override async alarm(): Promise<void> {
		await this.#arm({ beforeWork: true });
		this.#harness.resume();
		await this.#startDueRuns();
		await this.#arm();
	}

	async runAlarmIfLost(): Promise<void> {
		await this.alarm();
	}

	async #ownerChat(): Promise<string | null> {
		const row = await this.env.DB.prepare("select chat_id from telegram_links where user_id = ?")
			.bind(this.#ownerId)
			.first<{ chat_id: string }>();
		return row?.chat_id ?? null;
	}

	async #sendToOwner(text: string): Promise<SendOutcome> {
		const chatId = await this.#ownerChat();
		if (chatId === null) return "telegram_not_linked";
		const result = await telegramClient(this.env.TELEGRAM_BOT_TOKEN).channel.send(chatId, text);
		switch (result.kind) {
			case "sent":
				return "sent";
			case "retry":
				return `Telegram is rate limiting; try again in ${result.afterSeconds} s`;
			default:
				return result.detail;
		}
	}

	async #admit(conversation: Conversation, input: ReplyInput): Promise<void> {
		await conversation.commit(async (tx: Tx) => {
			const admitted = await tx.doc(AdmittedInbound, conversation.id);
			if (admitted.seen.includes(input.requestId)) return;
			admitted.seen.push(input.requestId);
			admitted.seen.splice(0, admitted.seen.length - ADMITTED_LIMIT);
			await tx.createTask(this.#reply, input, { ownership: { kind: "conversation" }, background: true });
		}, context);
	}

	async #applyMode(conversation: Conversation, mode: Mode): Promise<void> {
		const { model, thinkingLevel } = this.#access;
		const tools = this.#toolsFor(mode);
		const stored = await conversation.agent(context);
		if (
			stored.model?.provider === model.provider &&
			stored.model.modelId === model.modelId &&
			stored.thinkingLevel === thinkingLevel &&
			stored.tools.map((tool) => tool.name).join() === tools.map((tool) => tool.name).join()
		)
			return;
		await conversation.configure({ model, thinkingLevel, tools }, context);
	}

	async #routineConversation(routineId: string): Promise<Conversation | undefined> {
		const routine = await conversationOf(this.#db, routineId);
		if (routine === undefined) return undefined;
		const existing =
			routine.conversationId === null
				? undefined
				: await this.#harness.conversation(routine.conversationId, context);
		if (existing !== undefined) {
			await this.#applyMode(existing, "routine");
			return existing;
		}
		const { model, thinkingLevel } = this.#access;
		const created = await this.#harness.createConversation(
			{ ownership: { kind: "ownerless" }, agent: { model, thinkingLevel, tools: this.#toolsFor("routine") } },
			context,
		);
		const kept = await keepFirstConversation(this.#db, routineId, created.id);
		if (kept === undefined) return undefined;
		if (kept === created.id) return created;
		return (await this.#harness.conversation(kept, context)) ?? created;
	}

	async #startDueRuns(): Promise<void> {
		const runs = await claimRunsToStart(this.#db, this.now());
		if (runs.length === 0) return;
		const chatId = await this.#ownerChat();
		for (const run of runs) {
			const conversation = await this.#routineConversation(run.routineId);
			if (conversation === undefined) continue;
			await this.#admit(conversation, {
				requestId: runRequestId(run),
				content: `Scheduled run of "${run.title}" for ${new Date(run.scheduledAt).toISOString()}.\n\n${run.instruction}`,
				chatId,
				routine: { routineId: run.routineId, scheduledAt: run.scheduledAt },
			});
			await markStarted(this.#db, run);
		}
	}

	async receive(actor: Actor, inbound: Inbound): Promise<void> {
		await this.#arm({ beforeWork: true });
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
		const question = await questionAnsweredBy(this.#db, inbound.id, this.now());
		if (question !== undefined) {
			await signalAs(
				actor,
				this.#ownerId,
				this.#harness,
				{ taskId: question.taskId, token: Answer, key: question.id, value: { text: modelText(inbound) } },
				context,
			);
			return;
		}
		await this.#admit(this.#main, {
			requestId: inbound.id,
			content: modelText(inbound),
			chatId: inbound.chatId,
			entry: { inbound: inbound.id, channel: inbound.channel },
		});
	}

	async memory(): Promise<Memory> {
		return readMemory(this.#db);
	}

	async setPersonalInfo(info: PersonalInfo): Promise<PersonalInfo> {
		return updatePersonalInfo(this.#db, info);
	}

	async addFact(text: string): Promise<FactResult> {
		return addFact(this.#db, crypto.randomUUID().slice(0, 8), text, this.now());
	}

	async replaceFact(id: string, text: string): Promise<FactResult> {
		return replaceFact(this.#db, id, text, this.now());
	}

	async forgetFact(id: string): Promise<boolean> {
		return forgetFact(this.#db, id);
	}

	async saveWorkstream(input: SaveWorkstreamInput, operationId: string): Promise<SaveWorkstreamResult> {
		return saveWorkstream(this.#db, input, `web:${operationId}`, this.now());
	}

	async forgetWorkstream(input: ForgetWorkstreamInput, operationId: string): Promise<ForgetWorkstreamResult> {
		return forgetWorkstream(this.#db, input, `web:${operationId}`, this.now());
	}

	async routines(): Promise<Routine[]> {
		return listRoutines(this.#db);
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
		await this.receive({ kind: "owner", userId: this.#ownerId, via: "web" }, inbound);
	}

	override async webSocketClose(socket: WebSocket): Promise<void> {
		await this.#unwatch(socket);
	}

	override async webSocketError(socket: WebSocket): Promise<void> {
		await this.#unwatch(socket);
	}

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
