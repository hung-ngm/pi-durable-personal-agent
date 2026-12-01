import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	type Activity,
	type AuditPage,
	type EntryPage,
	MESSAGE_ENTRY,
	type Memory,
	type MessageEntryData,
	type PersonalInfo,
	type Routine,
	type VaultItem,
	type VaultSetup,
} from "@pi-agent/contracts";
import { type EntryPageQuery, parseClientFrame, parseFrom } from "#channels/web-socket";
import type { Sandbox, Session } from "#container/protocol";
import { sendOutbound } from "#integrations/outbound";
import { sha256Hex } from "#lib/encoding";
import { readActivity, readAuditPage } from "./activity";
import { type Db, openDb } from "./core/db";
import type { AuditCursor } from "./core/effects";
import { type Inbound, type MessageInbound, modelText } from "./core/inbound";
import { Decision, decide } from "./domains/approvals";
import { type BrowserImage, browserLiveView, findImages, stopBrowserTask } from "./domains/browser";
import {
	addFact,
	type FactResult,
	forgetFact,
	forgetWorkstream,
	readMemory,
	replaceFact,
	type SaveWorkstreamInput,
	type SaveWorkstreamResult,
	saveWorkstream,
	updatePersonalInfo,
} from "./domains/memory";
import {
	Answer,
	failStaleRuns,
	listRoutines,
	nextDueAt,
	questionAnsweredBy,
	startDueRuns,
} from "./domains/routines";
import { egress, type Host, type PreviewTarget, previewTarget, removeHost } from "./domains/sandbox";
import type { AddResult, AddVaultItem } from "./domains/vault";
import { dismissSetup, pendingSetup, setupDismissed, setupSaved } from "./domains/vault";
import { type AgentRuntime, devToolsEnabled, gatewayModels, type ModelAccess, openRuntime } from "./runtime";
import { Scheduler, WAIT_BUDGET_MS } from "./scheduler";

const context = BACKGROUND_CONTEXT;

const ENTRY_PAGE = 50;

export class UserAgent extends DurableObject<Env> {
	#ownerId!: string;
	#db!: Db;
	#runtime!: AgentRuntime;
	#scheduler!: Scheduler;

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

	async #open(): Promise<void> {
		if (!this.ctx.id.name) throw new Error("A UserAgent must be addressed by its owner's user id");
		this.#ownerId = this.ctx.id.name;
		this.#scheduler = new Scheduler({
			storage: this.ctx.storage,
			now: () => this.now(),
			harness: () => this.#runtime.harness,
			nextDueAt: () => nextDueAt(this.#db),
			work: async () => {
				await failStaleRuns(this.#db, this.now());
				await startDueRuns(this.#runtime.deps);
			},
			budgetMs: () => this.wakeBudgetMs(),
		});
		await this.#scheduler.retryOpenOnFailure();
		this.#db = await openDb(this.ctx.storage);
		this.#runtime = await openRuntime(this.ctx, this.env, this.#db, {
			ownerId: this.#ownerId,
			now: () => this.now(),
			access: this.modelAccess(),
			devTools: this.devTools(),
			sandbox: this.sandbox(),
			wakeChanged: () => this.#scheduler.wakeChanged(),
			arm: (wake) => this.#scheduler.arm({ wake }),
			abort: (reason) => this.ctx.abort(reason),
		});
		await this.#scheduler.arm();
		this.#runtime.harness.resume();
		for (const socket of this.ctx.getWebSockets()) await this.#runtime.hub.accept(socket);
	}

	override async alarm(): Promise<void> {
		await this.#scheduler.onAlarm();
	}

	async runAlarmIfLost(): Promise<void> {
		await this.#scheduler.recoverLost();
	}

	async receive(senderId: string, inbound: Inbound): Promise<string | undefined> {
		if (senderId !== this.#ownerId)
			return inbound.kind === "decision" ? "Only the owner can decide." : undefined;
		await this.#scheduler.arm({ beforeWork: true });
		if (inbound.kind === "decision")
			return decide(this.#runtime.deps, inbound, (approval) =>
				this.#runtime.harness.signal(
					approval.taskId,
					Decision,
					approval.hash,
					{ allow: inbound.allow },
					context,
				),
			);
		await this.#message(inbound);
		return undefined;
	}

	async #message(inbound: MessageInbound): Promise<void> {
		const { deps, harness, main, submitInput } = this.#runtime;
		const question =
			inbound.channel === "web" ? undefined : await questionAnsweredBy(this.#db, inbound.id, this.now());
		if (question !== undefined) {
			const result = await harness.signal(
				question.taskId,
				Answer,
				question.id,
				{ text: deps.mask(modelText(inbound)) },
				context,
			);
			if (question.replay || (result !== "closed" && result !== "not_found")) return;
		}
		await submitInput(
			main,
			inbound.channel,
			{
				requestId: inbound.id,
				content: deps.mask(modelText(inbound)),
				entry: {
					kind: MESSAGE_ENTRY,
					data: { inbound: inbound.id, channel: inbound.channel } satisfies MessageEntryData,
				},
			},
			inbound.channel === "telegram" ? inbound.chatId : undefined,
		);
	}

	async egress(request: Request): Promise<Response> {
		const { deps, denied } = this.#runtime;
		return egress(
			{
				db: this.#db,
				now: () => this.now(),
				id: () => crypto.randomUUID(),
				send: sendOutbound,
				denied: (host) => denied.add(host),
				vault: deps.vault,
				effects: deps.effects,
			},
			request,
		);
	}

	async previewTarget(token: string): Promise<PreviewTarget | null> {
		return previewTarget(this.#db, token, this.now());
	}

	async browserLiveView(taskId: string): Promise<{ url: string } | { error: string }> {
		return browserLiveView(this.#runtime.deps, taskId);
	}

	async stopBrowserTask(taskId: string): Promise<boolean> {
		return stopBrowserTask(this.#runtime.deps, this.#runtime.harness, taskId, context);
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

	#activityDeps() {
		return {
			db: this.#db,
			mask: this.#runtime.deps.mask,
			previewDomain: this.#runtime.deps.previewDomain,
		};
	}

	async activity(): Promise<Activity> {
		let live: Session | null | "unknown";
		try {
			live = (await this.sandbox().status()).session;
		} catch {
			live = "unknown";
		}
		return readActivity(this.#activityDeps(), live, this.now());
	}

	async auditPage(before: AuditCursor): Promise<AuditPage> {
		return readAuditPage(this.#activityDeps(), before);
	}

	async removeSandboxHost(host: Host): Promise<boolean> {
		return removeHost(this.#db, host);
	}

	async vaultItems(): Promise<VaultItem[]> {
		return this.#runtime.deps.vault.list();
	}

	async addVaultItem(input: AddVaultItem): Promise<AddResult> {
		await this.#scheduler.arm({ beforeWork: true });
		const added = await this.#runtime.deps.vault.add(input, crypto.randomUUID(), this.now());
		if (!added.ok) return added;
		if (added.setup !== undefined) {
			await setupSaved(this.#runtime.deps, added.setup, added.item);
			await this.#runtime.hub.sync();
		}
		return { ok: true, item: added.item, created: added.created };
	}

	async vaultSetup(id: string): Promise<VaultSetup | undefined> {
		return pendingSetup(this.#db, id);
	}

	async dismissVaultSetup(id: string): Promise<boolean> {
		await this.#scheduler.arm({ beforeWork: true });
		const dismissed = await dismissSetup(this.#db, id, this.now());
		if (dismissed === undefined) return false;
		await setupDismissed(this.#runtime.deps, dismissed);
		await this.#runtime.hub.sync();
		return true;
	}

	async deleteVaultItem(name: string): Promise<boolean> {
		return this.#runtime.deps.vault.remove(name);
	}

	async entries(query: EntryPageQuery): Promise<string> {
		const page = await this.#runtime.main.entries(query, ENTRY_PAGE, undefined, context);
		return JSON.stringify({ entries: [...page.items], more: page.next !== undefined } satisfies EntryPage);
	}

	override async fetch(request: Request): Promise<Response> {
		if (request.headers.get("Upgrade") !== "websocket")
			return new Response("Expected a WebSocket", { status: 426 });
		const window = parseFrom(new URL(request.url).searchParams);
		if (window === null) return new Response("Bad from", { status: 400 });
		const { 0: client, 1: server } = new WebSocketPair();
		this.ctx.acceptWebSocket(server);
		await this.#runtime.hub.accept(server, window);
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
		await this.#runtime.hub.unwatch(socket);
	}

	override async webSocketError(socket: WebSocket): Promise<void> {
		await this.#runtime.hub.unwatch(socket);
	}
}
