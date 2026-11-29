import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { WatchHandle } from "@earendil-works/chord/watch";
import {
	type Conversation,
	type ConversationView,
	type ConversationWindow,
	defineDoc,
	Harness,
	type Tx,
	type Wake,
} from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import type {
	ApprovalCard,
	EntryPage,
	Memory,
	PersonalInfo,
	Routine,
	VaultItem,
	VaultSetup,
} from "../../shared/contracts";
import { decisionData, telegramClient } from "../channels/telegram";
import { type EntryPageQuery, parseClientFrame, parseFrom, serverFrame } from "../channels/web-socket";
import { exaClient } from "../integrations/exa";
import { googleClient } from "../integrations/google";
import { kernelClient } from "../integrations/kernel";
import { HEARTBEAT_MS, nextAlarm } from "./alarm";
import {
	APPROVAL_TTL_MS,
	type Approval,
	cancelConversationApprovals,
	closeApproval,
	getApproval,
	markNotified,
	pendingApprovals,
} from "./approvals/approvals";
import { Decision } from "./approvals/gate";
import { type AuditStatus, deliveryOutcome, type Effects, effects, settleInterruptedEffects } from "./audit";
import { type BrowserImage, findImages } from "./browser/images";
import { closeSession, openSessions } from "./browser/sessions";
import { browserCards, completeTask, getTask } from "./browser/tasks";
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
import { type Inbound, MESSAGE_ENTRY, type MessageInbound, modelText } from "./intake";
import { updatePersonalInfo } from "./memory/personal-info";
import { addFact, type FactResult, forgetFact, replaceFact } from "./memory/profile";
import { readMemory } from "./memory/recall";
import {
	type ForgetWorkstreamInput,
	type ForgetWorkstreamResult,
	forgetWorkstream,
	type SaveWorkstreamInput,
	type SaveWorkstreamResult,
	saveWorkstream,
} from "./memory/workstreams";
import { type Mode, setMode } from "./modes";
import { MAX_RETRIES, type ReplyInput, type ReplyTask, replyTask } from "./reply";
import { questionAnsweredBy } from "./routines/questions";
import {
	claimRunsToStart,
	conversationOf,
	failStaleRuns,
	keepFirstConversation,
	listRoutines,
	markStarted,
	nextDueAt,
	recordOutcome,
	runRequestId,
} from "./routines/routines";
import { logTiming } from "./tool-timing";
import { Answer } from "./tools/owner";
import { closeTaskBrowsers } from "./tools/run-browser";
import { dismissSetup, pendingSetup, pendingSetups, type SetupRow } from "./vault/setups";
import { type AddResult, type AddVaultItem, handle } from "./vault/types";
import { Vault } from "./vault/vault";

const context = BACKGROUND_CONTEXT;

const ADMITTED_LIMIT = 2_000;
const ENTRY_PAGE = 50;

const CLOSED_LABEL: Record<Approval["status"], string> = {
	pending: "Waiting for your decision.",
	approved: "Approved.",
	denied: "Denied.",
	expired: "Expired. Nothing ran.",
	cancelled: "Cancelled. Nothing ran.",
};

const APPROVAL_CUT = 3000;

const LIVE_VIEW_SECONDS = 600;

async function profileName(userId: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(userId));
	const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
	return `pda-${hex.slice(0, 40)}`;
}

function approvalText(approval: Approval): string {
	const args =
		approval.arguments.length > APPROVAL_CUT
			? `${approval.arguments.slice(0, APPROVAL_CUT)} (cut short)`
			: approval.arguments;
	return `${approval.tool}\n${args}`;
}

function card(approval: Approval): ApprovalCard {
	return {
		id: approval.id,
		tool: approval.tool,
		arguments: approval.arguments,
		expiresAt: approval.expiresAt,
	};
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
	#vault!: Vault;
	#effects!: Effects;
	#access!: ModelAccess;
	#toolsFor!: ReturnType<typeof buildRegistry>["toolsFor"];
	#deps!: AgentDeps;
	#lastBrowserFrame: string | undefined;
	#arming: Promise<void> = Promise.resolve();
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

	protected devTools(): boolean {
		return devToolsEnabled(this.env);
	}

	#ownerId!: string;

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
		this.#effects = effects(this.#db, () => this.now(), this.#vault.mask);
		this.#access = this.modelAccess();
		const { models, model, thinkingLevel } = this.#access;
		const telegram = telegramClient(this.env.TELEGRAM_BOT_TOKEN).channel;
		this.#reply = replyTask(
			telegram,
			this.#effects,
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
		);
		const deps: AgentDeps = {
			db: this.#db,
			now: () => this.now(),
			reply: this.#reply,
			sendToOwner: (key, text) => this.#sendToOwner(key, text),
			routinesChanged: () => this.#arm(),
			approvalOpened: (approval) => this.#approvalOpened(approval),
			approvalClosed: (approval) => this.#approvalClosed(approval),
			vault: this.#vault,
			setupsChanged: () => this.#broadcast(this.#setupsFrame()),
			browserChanged: () => this.#broadcastBrowser(),
			appUrl: new URL(this.env.BETTER_AUTH_URL).origin,
			mailDomain: this.env.EMAIL_FROM.split("@").at(-1) ?? "localhost",
			web: exaClient(this.env),
			google: googleClient(this.env, this.#ownerId),
			browsers: kernelClient(this.env, logTiming),
			files: this.env.FILES,
			browserProfile: await profileName(this.#ownerId),
			browserModel: browserModel(this.env, this.#access),
			devTools: this.devTools(),
		};
		this.#deps = deps;
		const { registry, toolsFor } = buildRegistry(deps);
		this.#toolsFor = toolsFor;
		this.#harness = await Harness.open(
			await openDurableObjectSqliteStorage(this.ctx.storage, { prefix: "pi_" }),
			{
				models,
				registry,
				now: () => this.now(),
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
		await this.#arm({ beforeWork: true });
		this.#harness.resume();
		await failStaleRuns(this.#db, this.now());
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

	async #sendToOwner(key: string, text: string): Promise<SendOutcome> {
		const chatId = await this.#ownerChat();
		if (chatId === null) return { kind: "not_sent", reason: "telegram_not_linked" };
		const telegram = telegramClient(this.env.TELEGRAM_BOT_TOKEN).channel;
		const chunks = telegram.chunk(this.#vault.mask(text));
		for (const [index, chunk] of chunks.entries()) {
			const part = chunks.length === 1 ? "" : `part ${index + 1} of ${chunks.length}: `;
			const effect = await this.#effects.run(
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
		await setMode(this.#db, created.id, "routine");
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
			await markStarted(this.#db, run, this.now());
		}
	}

	async receive(senderId: string, inbound: Inbound): Promise<string | undefined> {
		if (senderId !== this.#ownerId)
			return inbound.kind === "decision" ? "Only the owner can decide." : undefined;
		await this.#arm({ beforeWork: true });
		if (inbound.kind === "decision") return this.#decide(inbound);
		await this.#message(inbound);
		return undefined;
	}

	async #decide(decision: Extract<Inbound, { kind: "decision" }>): Promise<string> {
		const approval = await getApproval(this.#db, decision.approvalId);
		if (approval === undefined) return "That request no longer exists.";
		if (approval.status !== "pending") return `Already decided: ${CLOSED_LABEL[approval.status]}`;
		const result = await this.#harness.signal(
			approval.taskId,
			Decision,
			approval.hash,
			{ allow: decision.allow },
			context,
		);
		if (result === "closed") return CLOSED_LABEL.expired;
		if (result !== "delivered") return "Already decided.";
		const closed = await closeApproval(
			this.#db,
			approval.id,
			approval.hash,
			decision.allow ? "approved" : "denied",
			this.now(),
		);
		if (closed !== undefined) await this.#approvalClosed(closed);
		return decision.allow ? CLOSED_LABEL.approved : CLOSED_LABEL.denied;
	}

	async #approvalOpened(approval: Approval): Promise<number | undefined> {
		const chatId = await this.#ownerChat();
		let telegram: { chat: string; message: number } | null = null;
		const base = `approval-message:${approval.id}`;
		const tries = await this.#db.all<{ status: AuditStatus }>(
			"SELECT status FROM audit WHERE approval_id = ? AND action = 'telegram_send'",
			approval.id,
		);
		if (chatId !== null && tries.every((attempt) => attempt.status === "failed")) {
			const minutes = Math.round(APPROVAL_TTL_MS / 60_000);
			const whole = approval.arguments.length <= APPROVAL_CUT;
			const where = whole
				? ""
				: `This request is too long to show here. Read all of it and decide on the web: ${new URL(this.env.BETTER_AUTH_URL).origin}\n\n`;
			const sent = await this.#effects.run(
				{
					key: tries.length === 0 ? base : `${base}:${tries.length}`,
					action: "telegram_send",
					detail: `approval request for ${approval.tool}`,
					approvalId: approval.id,
				},
				() =>
					telegramClient(this.env.TELEGRAM_BOT_TOKEN).sendWithButtons(
						chatId,
						`Approve this action?\n\n${this.#vault.mask(approvalText(approval))}\n\n${where}New messages wait until you decide. The request expires in ${minutes} minutes.`,
						whole
							? [
									{ text: "Approve", data: decisionData(approval.id, true) },
									{ text: "Deny", data: decisionData(approval.id, false) },
								]
							: [],
					),
				deliveryOutcome,
			);
			const retryAt =
				sent.ran && sent.value.kind === "retry" ? this.now() + sent.value.afterSeconds * 1000 : undefined;
			if (retryAt !== undefined && tries.length < MAX_RETRIES && retryAt < approval.expiresAt) {
				await this.#broadcastApprovals();
				return retryAt;
			}
			if (sent.ran && sent.value.kind === "sent" && sent.value.messageId !== null)
				telegram = { chat: chatId, message: sent.value.messageId };
		}
		await markNotified(this.#db, approval.id, telegram);
		await this.#broadcastApprovals();
		return undefined;
	}

	async #approvalClosed(approval: Approval): Promise<void> {
		await this.#broadcastApprovals();
		const { telegramChat, telegramMessage } = approval;
		if (telegramChat === null || telegramMessage === null) return;
		await this.#effects.run(
			{
				key: `approval-close:${approval.id}`,
				action: "telegram_edit",
				detail: `approval ${approval.status} for ${approval.tool}`,
				approvalId: approval.id,
			},
			() =>
				telegramClient(this.env.TELEGRAM_BOT_TOKEN).replaceText(
					telegramChat,
					telegramMessage,
					`${this.#vault.mask(approvalText(approval))}\n\n${CLOSED_LABEL[approval.status]}`,
				),
			deliveryOutcome,
		);
	}

	async #approvalsFrame(): Promise<string> {
		const now = this.now();
		const open = (await pendingApprovals(this.#db)).filter((approval) => approval.expiresAt > now);
		return serverFrame({ type: "approvals", approvals: open.map(card) });
	}

	async #setupsFrame(): Promise<string> {
		return serverFrame({ type: "setups", setups: await pendingSetups(this.#db, "web") });
	}

	async #browserFrame(): Promise<string> {
		return serverFrame({ type: "browser", cards: await browserCards(this.#db) });
	}

	async #broadcastBrowser(): Promise<void> {
		const frame = await this.#browserFrame();
		if (frame === this.#lastBrowserFrame) return;
		this.#lastBrowserFrame = frame;
		await this.#broadcast(Promise.resolve(frame));
	}

	async #broadcastApprovals(): Promise<void> {
		await this.#broadcast(this.#approvalsFrame());
	}

	async #broadcast(build: Promise<string>): Promise<void> {
		const frame = await build;
		for (const socket of this.ctx.getWebSockets()) {
			try {
				socket.send(frame);
			} catch {
				await this.#unwatch(socket);
			}
		}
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
		if (inbound.channel === "web") {
			await this.#main.submit(
				{
					type: "input",
					content: this.#vault.mask(inbound.text),
					requestId: inbound.id,
					entry: { kind: MESSAGE_ENTRY, data: { inbound: inbound.id, channel: inbound.channel } },
				},
				context,
			);
			return;
		}
		await this.#admit(this.#main, {
			requestId: inbound.id,
			content: this.#vault.mask(modelText(inbound)),
			chatId: inbound.chatId,
			entry: { inbound: inbound.id, channel: inbound.channel },
		});
	}

	async browserLiveView(taskId: string): Promise<{ url: string } | { error: string }> {
		const [session] = await openSessions(this.#db, taskId);
		if (session === undefined) return { error: "This task has no open browser." };
		const minted = await this.#deps.browsers.liveView(session.id, LIVE_VIEW_SECONDS);
		if (minted.ok) return { url: minted.value };
		if (minted.error === "not_found") {
			await closeSession(this.#db, session.id, this.now());
			await this.#broadcastBrowser();
			return { error: "This browser has closed." };
		}
		return { error: "Kernel did not open a live view. Try again." };
	}

	async stopBrowserTask(taskId: string): Promise<boolean> {
		const task = await getTask(this.#db, taskId);
		if (task === undefined) return false;
		let closed: Approval[] = [];
		if (task.status === "running") {
			await completeTask(
				this.#db,
				taskId,
				{ status: "cancelled", message: "The owner stopped this task.", images: [] },
				this.now(),
			);
			closed = await cancelConversationApprovals(
				{ db: this.#db, now: () => this.now() },
				async (id) => (await this.#harness.getTask(id, context))?.conversationId,
				task.conversationId,
			);
			const worker = await this.#harness.conversation(task.conversationId, context);
			await worker?.abort(context);
		}
		await closeTaskBrowsers(this.#deps, taskId);
		await Promise.allSettled(closed.map((approval) => this.#approvalClosed(approval)));
		await this.#broadcastBrowser();
		return true;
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
		const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`web:${idempotencyKey}`));
		const id = [...new Uint8Array(digest, 0, 4)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
		return addFact(this.#db, id, text, this.now());
	}

	async replaceFact(id: string, text: string): Promise<FactResult> {
		return replaceFact(this.#db, id, text, this.now());
	}

	async forgetFact(id: string): Promise<boolean> {
		return forgetFact(this.#db, id);
	}

	async saveWorkstream(input: SaveWorkstreamInput, idempotencyKey: string): Promise<SaveWorkstreamResult> {
		return saveWorkstream(this.#db, input, `web:${idempotencyKey}`, this.now());
	}

	async forgetWorkstream(input: ForgetWorkstreamInput): Promise<ForgetWorkstreamResult> {
		return forgetWorkstream(this.#db, input, `web:${crypto.randomUUID()}`, this.now());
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
		if (!added.ok)
			return { ok: false, status: added.status === 404 ? 400 : added.status, error: added.error };
		if (added.setup !== undefined) {
			const { item } = added;
			const origins =
				item.origins.length === 0 ? "no origins, so it cannot be used yet" : item.origins.join(", ");
			await this.#setupFollowUp(
				added.setup,
				"app.vault_saved",
				item.name,
				`The owner saved ${handle(item.name)} for ${origins}.`,
			);
			await this.#broadcast(this.#setupsFrame());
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
		await this.#setupFollowUp(
			dismissed,
			"app.vault_dismissed",
			dismissed.name,
			`The owner dismissed the request to store ${handle(dismissed.name)}. Do not ask for it again unless the owner asks.`,
		);
		await this.#broadcast(this.#setupsFrame());
		return true;
	}

	async #setupFollowUp(setup: SetupRow, kind: string, name: string, content: string): Promise<void> {
		const conversation =
			setup.conversationId === this.#main.id
				? this.#main
				: await this.#harness.conversation(setup.conversationId, context);
		if (conversation === undefined) return;
		const requestId = `vault-setup:${setup.id}`;
		const entry = { kind, data: { setupId: setup.id, name, channel: setup.channel } };
		if (setup.channel === "web") {
			await conversation.submit({ type: "input", content, requestId, entry }, context);
			return;
		}
		await this.#admit(conversation, { requestId, content, chatId: await this.#ownerChat(), entry });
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
		await this.#watch(server, window);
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
		await this.#unwatch(socket);
	}

	override async webSocketError(socket: WebSocket): Promise<void> {
		await this.#unwatch(socket);
	}

	async #watch(socket: WebSocket, window: ConversationWindow = savedCursor(socket)): Promise<void> {
		const watch = await this.#main.watch(context, window);
		this.#watches.set(socket, watch);
		try {
			sendView(socket, serverFrame({ type: "view", view: watch.value }), watch.value);
			socket.send(await this.#approvalsFrame());
			socket.send(await this.#setupsFrame());
			socket.send(await this.#browserFrame());
		} catch {
			await this.#unwatch(socket);
			return;
		}
		watch.start(async (call) => {
			if (call.kind !== "value") return;
			try {
				sendView(socket, serverFrame({ type: "ops", ops: call.ops }), call.value);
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
