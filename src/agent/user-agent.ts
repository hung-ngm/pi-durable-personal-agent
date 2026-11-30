import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Wake } from "@earendil-works/pi-durable";
import {
	type EntryPage,
	MESSAGE_ENTRY,
	type Memory,
	type MessageEntryData,
	type PersonalInfo,
	type Routine,
	type VaultItem,
	type VaultSetup,
} from "../../shared/contracts";
import { type EntryPageQuery, parseClientFrame, parseFrom } from "../channels/web-socket";
import type { Sandbox } from "../container/protocol";
import { sendOutbound } from "../integrations/outbound";
import { sha256Hex } from "../lib/encoding";
import { type Db, openDb } from "./core/db";
import { type Inbound, type MessageInbound, modelText } from "./core/inbound";
import { Decision } from "./domains/approvals/gate";
import { decide } from "./domains/approvals/notices";
import { browserLiveView, stopBrowserTask } from "./domains/browser/delegate";
import { type BrowserImage, findImages } from "./domains/browser/images";
import { updatePersonalInfo } from "./domains/memory/personal-info";
import { addFact, type FactResult, forgetFact, replaceFact } from "./domains/memory/profile";
import { readMemory } from "./domains/memory/recall";
import {
	forgetWorkstream,
	type SaveWorkstreamInput,
	type SaveWorkstreamResult,
	saveWorkstream,
} from "./domains/memory/workstreams";
import { questionAnsweredBy } from "./domains/routines/questions";
import { failStaleRuns, listRoutines, nextDueAt } from "./domains/routines/routines";
import { startDueRuns } from "./domains/routines/start";
import { Answer } from "./domains/routines/tools";
import { egress } from "./domains/sandbox/egress";
import { type PreviewTarget, previewTarget } from "./domains/sandbox/ports";
import { dismissSetup, pendingSetup, setupDismissed, setupSaved } from "./domains/vault/setups";
import type { AddResult, AddVaultItem } from "./domains/vault/types";
import { type AgentRuntime, devToolsEnabled, gatewayModels, type ModelAccess, openRuntime } from "./runtime";

const context = BACKGROUND_CONTEXT;

const ENTRY_PAGE = 50;

const HEARTBEAT_MS = 30_000;
const WAIT_BUDGET_MS = 10 * 60_000;

function nextAlarm(now: number, wake: Wake, routineDueAt: number | undefined): number | undefined {
	const candidates = [wake.active ? now + HEARTBEAT_MS : undefined, wake.at, routineDueAt].filter(
		(at): at is number => at !== undefined,
	);
	return candidates.length === 0 ? undefined : Math.min(...candidates);
}

export class UserAgent extends DurableObject<Env> {
	#ownerId!: string;
	#db!: Db;
	#runtime!: AgentRuntime;
	#arming: Promise<void> = Promise.resolve();
	#waiting: Promise<void> | undefined;
	#wakeChanged: (() => void) | undefined;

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
		this.#runtime = await openRuntime(this.ctx, this.env, this.#db, {
			ownerId: this.#ownerId,
			now: () => this.now(),
			access: this.modelAccess(),
			devTools: this.devTools(),
			sandbox: this.sandbox(),
			wakeChanged: () => this.#wakeChanged?.(),
			arm: (wake) => this.#arm({ wake }),
			abort: (reason) => this.ctx.abort(reason),
		});
		await this.#arm();
		this.#runtime.harness.resume();
		for (const socket of this.ctx.getWebSockets()) await this.#runtime.hub.accept(socket);
	}

	#arm({ beforeWork = false, wake }: { beforeWork?: boolean; wake?: Wake | undefined } = {}): Promise<void> {
		const armed = this.#arming.then(async () => {
			const current = wake ?? this.#runtime.harness.wake();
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
		if (this.#waiting !== undefined || !this.#runtime.harness.wake().active) return;
		this.#waiting = this.#waitWhileActive(this.now() + this.wakeBudgetMs()).finally(() => {
			this.#waiting = undefined;
		});
		await this.#waiting;
		await this.#arm();
	}

	async #waitWhileActive(deadline: number): Promise<void> {
		const { harness } = this.#runtime;
		let wake = harness.wake();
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
			if (wake.at !== undefined && this.now() >= wake.at) harness.resume();
			wake = harness.wake();
		}
	}

	async #wakeStep(): Promise<void> {
		await this.#arm({ beforeWork: true });
		this.#runtime.harness.resume();
		await failStaleRuns(this.#db, this.now());
		await startDueRuns(this.#runtime.deps);
		await this.#arm();
	}

	async runAlarmIfLost(): Promise<void> {
		await this.#wakeStep();
	}

	async receive(senderId: string, inbound: Inbound): Promise<string | undefined> {
		if (senderId !== this.#ownerId)
			return inbound.kind === "decision" ? "Only the owner can decide." : undefined;
		await this.#arm({ beforeWork: true });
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

	async vaultItems(): Promise<VaultItem[]> {
		return this.#runtime.deps.vault.list();
	}

	async addVaultItem(input: AddVaultItem): Promise<AddResult> {
		await this.#arm({ beforeWork: true });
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
		await this.#arm({ beforeWork: true });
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
