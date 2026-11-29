import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type Conversation, defineDoc, Harness, type Tx, type Wake } from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import {
	type ChannelId,
	type EntryPage,
	MESSAGE_ENTRY,
	type Memory,
	type MessageEntryData,
	type PersonalInfo,
	type Routine,
	type VaultItem,
	type VaultSetup,
} from "../../shared/contracts";
import { linkedChatId } from "../auth/telegram-link";
import { deliveryOutcome } from "../channels/channel";
import { telegramClient } from "../channels/telegram";
import { type EntryPageQuery, parseClientFrame, parseFrom } from "../channels/web-socket";
import { sendOutbound } from "../integrations/egress";
import { exaClient } from "../integrations/exa";
import { googleClient } from "../integrations/google";
import { kernelClient } from "../integrations/kernel";
import { sha256Hex } from "../lib/encoding";
import type { Sandbox } from "../sandbox/user-sandbox";
import { HEARTBEAT_MS, nextAlarm, WAIT_BUDGET_MS } from "./alarm";
import { Decision } from "./approvals/gate";
import { type ApprovalNoticeDeps, approvalClosed, approvalOpened, decide } from "./approvals/notices";
import { effects, settleInterruptedEffects } from "./audit";
import { browserLiveView, stopBrowserTask } from "./browser/control";
import { type BrowserImage, findImages } from "./browser/images";
import { type Db, openDb } from "./db";
import {
	type AgentDeps,
	browserModel,
	buildRegistry,
	devToolsEnabled,
	gatewayModels,
	type ModelAccess,
	type SendOutcome,
} from "./harness";
import { type Inbound, type MessageInbound, modelText } from "./intake";
import { updatePersonalInfo } from "./memory/personal-info";
import { addFact, type FactResult, forgetFact, replaceFact } from "./memory/profile";
import { readMemory } from "./memory/recall";
import {
	forgetWorkstream,
	type SaveWorkstreamInput,
	type SaveWorkstreamResult,
	saveWorkstream,
} from "./memory/workstreams";
import { type Mode, setMode } from "./modes";
import { type ReplyInput, replyTask } from "./reply";
import { questionAnsweredBy } from "./routines/questions";
import { failStaleRuns, listRoutines, nextDueAt, recordOutcome } from "./routines/routines";
import { type RoutineStartDeps, startDueRuns } from "./routines/start";
import { deniedHosts, egress } from "./sandbox/egress";
import { type PreviewTarget, previewDomain, previewTarget } from "./sandbox/ports";
import { logTiming } from "./tool-timing";
import { Answer } from "./tools/owner";
import {
	dismissSetup,
	type FollowUp,
	pendingSetup,
	type SetupFollowUpDeps,
	setupDismissed,
	setupSaved,
} from "./vault/setups";
import type { AddResult, AddVaultItem } from "./vault/types";
import { Vault } from "./vault/vault";
import { type WebSocketHub, webSocketHub } from "./ws-hub";

const context = BACKGROUND_CONTEXT;

const ADMITTED_LIMIT = 2_000;
const ENTRY_PAGE = 50;

async function profileName(userId: string): Promise<string> {
	return `pda-${(await sha256Hex(userId)).slice(0, 40)}`;
}

const AdmittedInbound = defineDoc<{ seen: string[] }>({
	kind: "app.admitted",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ seen: [] }),
	checkpointWhen: () => false,
});

type UserAgentDeps = AgentDeps & ApprovalNoticeDeps & SetupFollowUpDeps & RoutineStartDeps;

export class UserAgent extends DurableObject<Env> {
	#ownerId!: string;
	#db!: Db;
	#vault!: Vault;
	#access!: ModelAccess;
	#toolsFor!: ReturnType<typeof buildRegistry>["toolsFor"];
	#deps!: UserAgentDeps;
	#harness!: Harness;
	#main!: Conversation;
	#hub!: WebSocketHub;
	#arming: Promise<void> = Promise.resolve();
	#waiting: Promise<void> | undefined;
	#wakeChanged: (() => void) | undefined;
	readonly #denied = deniedHosts();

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

	protected wakeBudgetMs(): number {
		return WAIT_BUDGET_MS;
	}

	protected devTools(): boolean {
		return devToolsEnabled(this.env);
	}

	protected sandbox(): Sandbox {
		return this.env.USER_SANDBOX.getByName(this.#ownerId);
	}

	async #retryOpenOnFailure(): Promise<void> {
		const retryAt = this.now() + HEARTBEAT_MS;
		const current = await this.ctx.storage.getAlarm();
		if (current === null || current > retryAt) await this.ctx.storage.setAlarm(retryAt);
	}

	async #open(): Promise<void> {
		if (!this.ctx.id.name) throw new Error("A UserAgent must be addressed by its owner's user id");
		this.#ownerId = this.ctx.id.name;
		await this.#retryOpenOnFailure();
		this.#db = await openDb(this.ctx.storage);
		await settleInterruptedEffects(this.#db, this.now());
		this.#vault = await Vault.open(this.#db, this.env.VAULT_MASTER_KEY);
		this.#access = this.modelAccess();
		const audit = effects(this.#db, () => this.now(), this.#vault.mask);
		const telegram = telegramClient(this.env.TELEGRAM_BOT_TOKEN);
		this.#deps = {
			db: this.#db,
			now: () => this.now(),
			effects: audit,
			telegram,
			vault: this.#vault,
			mask: this.#vault.mask,
			reply: replyTask(
				telegram.channel,
				audit,
				(run, succeeded) => recordOutcome(this.#db, run, succeeded, this.now()),
				this.#vault.mask,
				{
					find: (ids) => findImages(this.#db, ids),
					load: async (image) => {
						const object = await this.env.FILES.get(image.key);
						if (object === null) return null;
						return {
							label: image.label,
							mediaType: image.mediaType,
							bytes: new Uint8Array(await object.arrayBuffer()),
						};
					},
				},
			),
			ownerChat: () => this.#ownerChat(),
			sendToOwner: (key, text) => this.#sendToOwner(key, text),
			syncUi: () => this.#hub.sync(),
			routinesChanged: () => {
				this.#wakeChanged?.();
				return this.#arm();
			},
			approvalOpened: (approval) => approvalOpened(this.#deps, approval),
			approvalClosed: (approval) => approvalClosed(this.#deps, approval),
			conversation: async (id) =>
				id === this.#main.id ? this.#main : this.#harness.conversation(id, context),
			createConversation: (mode) =>
				this.#harness.createConversation(
					{
						ownership: { kind: "ownerless" },
						agent: this.#agent(mode),
						init: (tx, id) => setMode(tx, id, mode),
					},
					context,
				),
			applyMode: (conversation, mode) => this.#applyMode(conversation, mode),
			admit: (conversation, input) => this.#admit(conversation, input),
			submitInput: (conversation, channel, input) => this.#submitInput(conversation, channel, input),
			appUrl: new URL(this.env.BETTER_AUTH_URL).origin,
			mailDomain: this.env.EMAIL_FROM.split("@").at(-1) ?? "localhost",
			web: exaClient(this.env),
			google: googleClient(this.env, this.#ownerId),
			browsers: kernelClient(this.env, logTiming),
			files: this.env.FILES,
			browserProfile: await profileName(this.#ownerId),
			browserModel: browserModel(this.env, this.#access),
			sandbox: this.sandbox(),
			sandboxDenied: this.#denied,
			previewDomain: previewDomain(this.env.PREVIEW_DOMAIN, this.env.BETTER_AUTH_URL),
			devTools: this.devTools(),
		};
		const { registry, toolsFor } = buildRegistry(this.#deps);
		this.#toolsFor = toolsFor;
		this.#harness = await Harness.open(
			await openDurableObjectSqliteStorage(this.ctx.storage, { prefix: "pi_" }),
			{
				models: this.#access.models,
				registry,
				now: () => this.now(),
				onWake: (wake) => {
					this.#wakeChanged?.();
					void this.#arm({ wake }).catch(() => this.ctx.abort("Alarm write failed"));
				},
				onReport: (report) =>
					logTiming({
						event: "pi_report",
						kind: report.kind,
						error: report.error instanceof Error ? report.error.message : String(report.error),
					}),
			},
			context,
		);
		void this.#harness.closed.then((end) => {
			this.#wakeChanged?.();
			if (end.kind === "failed") this.ctx.abort("Harness failed");
		});
		const { model, thinkingLevel } = this.#access;
		this.#main = await this.#harness.root(context, { agent: { model, thinkingLevel } });
		this.#hub = webSocketHub(this.ctx, this.#db, this.#main, () => this.now());
		await this.#applyMode(this.#main, "chat");
		await this.#arm();
		this.#harness.resume();
		for (const socket of this.ctx.getWebSockets()) await this.#hub.accept(socket);
	}

	#arm({ beforeWork = false, wake }: { beforeWork?: boolean; wake?: Wake } = {}): Promise<void> {
		const armed = this.#arming.then(async () => {
			const current = wake ?? this.#harness.wake();
			const at = nextAlarm(
				this.now(),
				{ ...current, active: beforeWork || current.active },
				await nextDueAt(this.#db),
			);
			return at === undefined ? this.ctx.storage.deleteAlarm() : this.ctx.storage.setAlarm(at);
		});
		this.#arming = armed.catch(() => undefined);
		return armed;
	}

	override async alarm(): Promise<void> {
		await this.#wakeStep();
		if (this.#waiting !== undefined || !this.#harness.wake().active) return;
		this.#waiting = this.#waitWhileActive(this.now() + this.wakeBudgetMs()).finally(() => {
			this.#waiting = undefined;
		});
		await this.#waiting;
		await this.#arm();
	}

	async #waitWhileActive(deadline: number): Promise<void> {
		let wake = this.#harness.wake();
		while (wake.active) {
			const due = await nextDueAt(this.#db);
			const now = this.now();
			if (now >= deadline || (due !== undefined && now >= due)) return;
			const until = Math.min(deadline, due ?? deadline, wake.at ?? deadline);
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, until - now);
				this.#wakeChanged = () => {
					clearTimeout(timer);
					resolve();
				};
			});
			this.#wakeChanged = undefined;
			if (wake.at !== undefined && this.now() >= wake.at) this.#harness.resume();
			wake = this.#harness.wake();
		}
	}

	async #wakeStep(): Promise<void> {
		await this.#arm({ beforeWork: true });
		this.#harness.resume();
		await failStaleRuns(this.#db, this.now());
		await startDueRuns(this.#deps);
		await this.#arm();
	}

	async runAlarmIfLost(): Promise<void> {
		await this.#wakeStep();
	}

	#ownerChat(): Promise<string | null> {
		return linkedChatId(this.env.DB, this.#ownerId);
	}

	async #sendToOwner(key: string, text: string): Promise<SendOutcome> {
		const chatId = await this.#ownerChat();
		if (chatId === null) return { kind: "not_sent", reason: "telegram_not_linked" };
		const telegram = this.#deps.telegram.channel;
		const chunks = telegram.chunk(this.#vault.mask(text));
		for (const [index, chunk] of chunks.entries()) {
			const part = chunks.length === 1 ? "" : `part ${index + 1} of ${chunks.length}: `;
			const effect = await this.#deps.effects.run(
				{
					key: index === 0 ? key : `${key}:${index}`,
					action: "telegram_send",
					detail: `${part}message to the owner`,
				},
				() => telegram.send(chatId, chunk),
				deliveryOutcome,
			);
			if (!effect.ran) {
				if (effect.status === "succeeded") continue;
				return { kind: "not_sent", reason: `${part}the send was already ${effect.status}` };
			}
			const result = effect.value;
			if (result.kind === "sent") continue;
			if (result.kind === "retry")
				return {
					kind: "not_sent",
					reason: `${part}Telegram is rate limiting; try again in ${result.afterSeconds} s`,
				};
			return { kind: "not_sent", reason: `${part}${result.detail}` };
		}
		return { kind: "sent" };
	}

	async #admit(conversation: Conversation, input: ReplyInput): Promise<void> {
		await conversation.commit(async (tx: Tx) => {
			const admitted = await tx.doc(AdmittedInbound, conversation.id);
			if (admitted.seen.includes(input.requestId)) return;
			admitted.seen.push(input.requestId);
			admitted.seen.splice(0, admitted.seen.length - ADMITTED_LIMIT);
			await tx.createTask(this.#deps.reply, input, { ownership: { kind: "conversation" }, background: true });
		}, context);
	}

	async #submitInput(
		conversation: Conversation,
		channel: ChannelId,
		input: FollowUp,
		chatId?: string,
	): Promise<void> {
		if (channel === "web") {
			const { requestId, content, entry } = input;
			await conversation.submit({ type: "input", content, requestId, entry }, context);
			return;
		}
		await this.#admit(conversation, { ...input, chatId: chatId ?? (await this.#ownerChat()) });
	}

	#agent(mode: Mode) {
		const { model, thinkingLevel } = this.#access;
		return { model, thinkingLevel, tools: this.#toolsFor(mode) };
	}

	async #applyMode(conversation: Conversation, mode: Mode): Promise<void> {
		const agent = this.#agent(mode);
		const stored = await conversation.agent(context);
		if (
			stored.model?.provider === agent.model.provider &&
			stored.model.modelId === agent.model.modelId &&
			stored.thinkingLevel === agent.thinkingLevel &&
			stored.tools.map((tool) => tool.name).join() === agent.tools.map((tool) => tool.name).join()
		)
			return;
		await conversation.configure(agent, context);
	}

	async receive(senderId: string, inbound: Inbound): Promise<string | undefined> {
		if (senderId !== this.#ownerId)
			return inbound.kind === "decision" ? "Only the owner can decide." : undefined;
		await this.#arm({ beforeWork: true });
		if (inbound.kind === "decision")
			return decide(this.#deps, inbound, (approval) =>
				this.#harness.signal(approval.taskId, Decision, approval.hash, { allow: inbound.allow }, context),
			);
		await this.#message(inbound);
		return undefined;
	}

	async #message(inbound: MessageInbound): Promise<void> {
		const question =
			inbound.channel === "web" ? undefined : await questionAnsweredBy(this.#db, inbound.id, this.now());
		if (question !== undefined) {
			const result = await this.#harness.signal(
				question.taskId,
				Answer,
				question.id,
				{ text: this.#vault.mask(modelText(inbound)) },
				context,
			);
			if (question.replay || (result !== "closed" && result !== "not_found")) return;
		}
		await this.#submitInput(
			this.#main,
			inbound.channel,
			{
				requestId: inbound.id,
				content: this.#vault.mask(modelText(inbound)),
				entry: {
					kind: MESSAGE_ENTRY,
					data: { inbound: inbound.id, channel: inbound.channel } satisfies MessageEntryData,
				},
			},
			inbound.channel === "telegram" ? inbound.chatId : undefined,
		);
	}

	async egress(request: Request): Promise<Response> {
		return egress(
			{
				db: this.#db,
				now: () => this.now(),
				id: () => crypto.randomUUID(),
				send: sendOutbound,
				denied: (host) => this.#denied.add(host),
				vault: this.#vault,
				effects: this.#deps.effects,
			},
			request,
		);
	}

	async previewTarget(token: string): Promise<PreviewTarget | null> {
		return previewTarget(this.#db, token, this.now());
	}

	async browserLiveView(taskId: string): Promise<{ url: string } | { error: string }> {
		return browserLiveView(this.#deps, taskId);
	}

	async stopBrowserTask(taskId: string): Promise<boolean> {
		return stopBrowserTask(this.#deps, this.#harness, taskId, context);
	}

	async browserImage(id: string): Promise<BrowserImage | null> {
		const [image] = await findImages(this.#db, [id]);
		return image ?? null;
	}

	async memory(): Promise<Memory> {
		return readMemory(this.#db);
	}

	async setPersonalInfo(info: PersonalInfo): Promise<PersonalInfo> {
		return updatePersonalInfo(this.#db, info);
	}

	async addFact(text: string, idempotencyKey: string): Promise<FactResult> {
		const id = (await sha256Hex(`web:${idempotencyKey}`)).slice(0, 8);
		return addFact(this.#db, id, text, this.now());
	}

	async replaceFact(id: string, text: string): Promise<FactResult> {
		return replaceFact(this.#db, id, text, this.now());
	}

	async forgetFact(id: string): Promise<boolean> {
		return forgetFact(this.#db, id);
	}

	async saveWorkstream(input: SaveWorkstreamInput): Promise<SaveWorkstreamResult> {
		return saveWorkstream(this.#db, input, this.now());
	}

	async forgetWorkstream(id: string): Promise<boolean> {
		return forgetWorkstream(this.#db, id);
	}

	async routines(): Promise<Routine[]> {
		return listRoutines(this.#db);
	}

	async vaultItems(): Promise<VaultItem[]> {
		return this.#vault.list();
	}

	async addVaultItem(input: AddVaultItem): Promise<AddResult> {
		await this.#arm({ beforeWork: true });
		const added = await this.#vault.add(input, crypto.randomUUID(), this.now());
		if (!added.ok) return added;
		if (added.setup !== undefined) {
			await setupSaved(this.#deps, added.setup, added.item);
			await this.#hub.sync();
		}
		return { ok: true, item: added.item, created: added.created };
	}

	async vaultSetup(id: string): Promise<VaultSetup | undefined> {
		return pendingSetup(this.#db, id);
	}

	async dismissVaultSetup(id: string): Promise<boolean> {
		await this.#arm({ beforeWork: true });
		const dismissed = await dismissSetup(this.#db, id, this.now());
		if (dismissed === undefined) return false;
		await setupDismissed(this.#deps, dismissed);
		await this.#hub.sync();
		return true;
	}

	async deleteVaultItem(name: string): Promise<boolean> {
		return this.#vault.remove(name);
	}

	async entries(query: EntryPageQuery): Promise<string> {
		const page = await this.#main.entries(query, ENTRY_PAGE, undefined, context);
		return JSON.stringify({ entries: [...page.items], more: page.next !== undefined } satisfies EntryPage);
	}

	override async fetch(request: Request): Promise<Response> {
		if (request.headers.get("Upgrade") !== "websocket")
			return new Response("Expected a WebSocket", { status: 426 });
		const window = parseFrom(new URL(request.url).searchParams);
		if (window === null) return new Response("Bad from", { status: 400 });
		const { 0: client, 1: server } = new WebSocketPair();
		this.ctx.acceptWebSocket(server);
		await this.#hub.accept(server, window);
		return new Response(null, { status: 101, webSocket: client });
	}

	override async webSocketMessage(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
		const inbound = parseClientFrame(data);
		if (inbound === null) {
			socket.close(1003, "Malformed frame");
			return;
		}
		await this.receive(this.#ownerId, inbound);
	}

	override async webSocketClose(socket: WebSocket): Promise<void> {
		await this.#hub.unwatch(socket);
	}

	override async webSocketError(socket: WebSocket): Promise<void> {
		await this.#hub.unwatch(socket);
	}
}
