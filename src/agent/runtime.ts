import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createModels, type Message, type Models, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { cloudflareAIGatewayProvider } from "@earendil-works/pi-ai/providers/cloudflare-ai-gateway";
import {
	type Conversation,
	createRegistry,
	defineDoc,
	defineExtension,
	GenerationTask,
	Harness,
	hook,
	type ModelRef,
	type PromptInput,
	section,
	ToolTask,
	type Tx,
	type Wake,
} from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import type { ChannelId } from "../../shared/contracts";
import { linkedChatId } from "../auth/telegram-link";
import { telegramClient } from "../channels/telegram";
import { exaClient } from "../integrations/exa";
import { googleClient } from "../integrations/google";
import { kernelClient } from "../integrations/kernel";
import { sha256Hex } from "../lib/encoding";
import type { Sandbox } from "../sandbox/user-sandbox";
import { effects, settleInterruptedEffects } from "./audit";
import type { Db } from "./db";
import { sendToOwner } from "./delivery";
import { approvalGate } from "./domains/approvals/gate";
import { type ApprovalNoticeDeps, approvalClosed, approvalOpened } from "./domains/approvals/notices";
import { findImages } from "./domains/browser/images";
import { BROWSER_STATE_TOOLS, browserWorkerTools, runBrowserTools } from "./domains/browser/tools";
import { calendarTools } from "./domains/google/calendar";
import { contactsTools } from "./domains/google/contacts";
import { gmailTools } from "./domains/google/gmail";
import { personalInfoSection, profileSection, workstreamsSection } from "./domains/memory/recall";
import { memoryTools } from "./domains/memory/tools";
import { ownerTools } from "./domains/owner/tools";
import { recordOutcome, routineForConversation } from "./domains/routines/routines";
import type { RoutineStartDeps } from "./domains/routines/start";
import { routineTools } from "./domains/routines/tools";
import { type DeniedHosts, deniedHosts } from "./domains/sandbox/egress";
import { allowedHosts } from "./domains/sandbox/hosts";
import { previewDomain } from "./domains/sandbox/ports";
import { sandboxTools } from "./domains/sandbox/tools";
import { devTools } from "./domains/vault/dev-tools";
import { maskExtension } from "./domains/vault/hooks";
import type { FollowUp, SetupFollowUpDeps } from "./domains/vault/setups";
import { vaultTools } from "./domains/vault/tools";
import { Vault } from "./domains/vault/vault";
import { webTools } from "./domains/web/tools";
import { type MemorySection, type Mode, modeOf, SECTIONS, setMode } from "./modes";
import { COORDINATOR_RULES, PERSONA, routineRules, sandboxRules, WORKER_PERSONA } from "./prompts";
import { type ReplyInput, replyTask } from "./reply";
import {
	type AgentDeps,
	type BrowserModel,
	logTiming,
	toolManifest,
	toolTiming,
	untrusted,
} from "./tool-kit";
import { type WebSocketHub, webSocketHub } from "./ws-hub";

const context = BACKGROUND_CONTEXT;

const ADMITTED_LIMIT = 2_000;

export type ModelAccess = { models: Models; model: ModelRef; thinkingLevel: ModelThinkingLevel };

type ThinkingOn = Exclude<ModelThinkingLevel, "off">;

export function gatewayModels(env: Env): ModelAccess & { thinkingLevel: ThinkingOn } {
	const values: Record<string, string> = {
		CLOUDFLARE_API_KEY: env.CF_AIG_TOKEN,
		CLOUDFLARE_ACCOUNT_ID: env.AI_GATEWAY_ACCOUNT_ID,
		CLOUDFLARE_GATEWAY_ID: env.AI_GATEWAY_ID,
	};
	const models = createModels({
		authContext: { env: async (name) => values[name] || undefined, fileExists: async () => false },
	});
	models.setProvider(cloudflareAIGatewayProvider());
	return { models, model: { provider: "cloudflare-ai-gateway", modelId: env.MODEL }, thinkingLevel: "low" };
}

function browserModel(env: Pick<Env, "BROWSER_MODEL">, access: ModelAccess): BrowserModel {
	return {
		model: env.BROWSER_MODEL === "" ? access.model : { ...access.model, modelId: env.BROWSER_MODEL },
		thinkingLevel: access.thinkingLevel,
	};
}

export function devToolsEnabled(env: Pick<Env, "BETTER_AUTH_URL">): boolean {
	return new URL(env.BETTER_AUTH_URL).hostname === "localhost";
}

function stampSendTime(messages: readonly Message[]): readonly Message[] {
	const index = messages.findLastIndex((message) => message.role === "user");
	const user = messages[index];
	if (user?.role !== "user") return messages;
	const stamp = { type: "text" as const, text: `[Sent at ${new Date(user.timestamp).toISOString()}]` };
	const content =
		typeof user.content === "string" ? [{ type: "text" as const, text: user.content }] : user.content;
	return messages.with(index, { ...user, content: [...content, stamp] });
}

function buildRegistry(deps: AgentDeps) {
	const mode = (input: PromptInput, context: Context) =>
		modeOf(deps.db, input.read, input.conversationId, context);
	const modeSection = (key: MemorySection, render: (db: Db) => Promise<string | undefined>) =>
		section(key, async (input, context) =>
			SECTIONS[await mode(input, context)].includes(key) ? render(deps.db) : undefined,
		);

	const registry = createRegistry();
	registry.install(
		defineExtension({
			name: "persona",
			sections: [
				section(
					"persona",
					async (input, context) =>
						(await mode(input, context)) === "browser"
							? WORKER_PERSONA
							: `${PERSONA}\n\n${COORDINATOR_RULES(deps.appUrl)}`,
					{ tag: false },
				),
				modeSection("personal_info", personalInfoSection),
				modeSection("profile", profileSection),
				modeSection("workstreams", (db) => workstreamsSection(db, (text) => untrusted("memory", text))),
				section("routine", async (input, context) => {
					if ((await mode(input, context)) !== "routine") return undefined;
					const routine = await routineForConversation(deps.db, input.conversationId);
					return routineRules(routine?.title);
				}),
				section("sandbox", async (input, context) =>
					(await mode(input, context)) === "browser"
						? undefined
						: sandboxRules([...(await allowedHosts(deps.db))], deps.previewDomain),
				),
			],
			hooks: [
				hook(GenerationTask, {
					beforeRequest: ({ messages }) => ({ messages: stampSendTime(messages) }),
				}),
			],
		}),
	);
	if (deps.devTools) deps.vault.allowDevSink();
	const manifest = toolManifest([
		...memoryTools(deps),
		...routineTools(deps),
		...ownerTools(deps),
		...vaultTools(deps),
		...webTools(deps),
		...gmailTools(deps),
		...calendarTools(deps),
		...contactsTools(deps),
		...runBrowserTools({ ...deps, workerTools: () => manifest.inMode("browser") }),
		...sandboxTools(deps),
		...browserWorkerTools(deps),
		...(deps.devTools ? devTools(deps) : []),
	]);
	const { tools } = manifest;
	registry.install(defineExtension({ name: "assistant", tools }));
	registry.install(defineExtension({ name: "replies", tasks: [deps.reply] }));
	registry.install(toolTiming());
	const browserStateTools = new Set(BROWSER_STATE_TOOLS);
	registry.install(
		defineExtension({
			name: "browser-cards",
			hooks: [
				hook(ToolTask, {
					afterTool: async (call) => {
						if (browserStateTools.has(call.name)) await deps.syncUi();
						return undefined;
					},
				}),
			],
		}),
	);
	registry.install(maskExtension(deps.vault.mask));
	registry.install(approvalGate({ ...deps, mask: deps.vault.mask, riskOf: manifest.riskOf }));
	return { registry, toolsFor: manifest.inMode };
}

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

export type UserAgentDeps = AgentDeps & ApprovalNoticeDeps & SetupFollowUpDeps & RoutineStartDeps;

export type RuntimeHooks = {
	ownerId: string;
	now(): number;
	access: ModelAccess;
	devTools: boolean;
	sandbox: Sandbox;
	wakeChanged(): void;
	arm(wake?: Wake): Promise<void>;
	abort(reason: string): void;
};

export type AgentRuntime = {
	deps: UserAgentDeps;
	harness: Harness;
	main: Conversation;
	hub: WebSocketHub;
	denied: DeniedHosts;
	submitInput(
		conversation: Conversation,
		channel: ChannelId,
		input: FollowUp,
		chatId?: string,
	): Promise<void>;
};

export async function openRuntime(
	ctx: DurableObjectState,
	env: Env,
	db: Db,
	hooks: RuntimeHooks,
): Promise<AgentRuntime> {
	const { ownerId, now, access } = hooks;
	await settleInterruptedEffects(db, now());
	const vault = await Vault.open(db, env.VAULT_MASTER_KEY);
	const audit = effects(db, now, vault.mask);
	const telegram = telegramClient(env.TELEGRAM_BOT_TOKEN);
	const denied = deniedHosts();
	let harness!: Harness;
	let main!: Conversation;
	let hub!: WebSocketHub;
	let toolsFor!: ReturnType<typeof buildRegistry>["toolsFor"];

	const ownerChat = (): Promise<string | null> => linkedChatId(env.DB, ownerId);

	const agent = (mode: Mode) => ({
		model: access.model,
		thinkingLevel: access.thinkingLevel,
		tools: toolsFor(mode),
	});

	const applyMode = async (conversation: Conversation, mode: Mode): Promise<void> => {
		const wanted = agent(mode);
		const stored = await conversation.agent(context);
		if (
			stored.model?.provider === wanted.model.provider &&
			stored.model.modelId === wanted.model.modelId &&
			stored.thinkingLevel === wanted.thinkingLevel &&
			stored.tools.map((tool) => tool.name).join() === wanted.tools.map((tool) => tool.name).join()
		)
			return;
		await conversation.configure(wanted, context);
	};

	const admit = async (conversation: Conversation, input: ReplyInput): Promise<void> => {
		await conversation.commit(async (tx: Tx) => {
			const admitted = await tx.doc(AdmittedInbound, conversation.id);
			if (admitted.seen.includes(input.requestId)) return;
			admitted.seen.push(input.requestId);
			admitted.seen.splice(0, admitted.seen.length - ADMITTED_LIMIT);
			await tx.createTask(deps.reply, input, { ownership: { kind: "conversation" }, background: true });
		}, context);
	};

	const submitInput = async (
		conversation: Conversation,
		channel: ChannelId,
		input: FollowUp,
		chatId?: string,
	): Promise<void> => {
		if (channel === "web") {
			const { requestId, content, entry } = input;
			await conversation.submit({ type: "input", content, requestId, entry }, context);
			return;
		}
		await admit(conversation, { ...input, chatId: chatId ?? (await ownerChat()) });
	};

	const deps: UserAgentDeps = {
		db,
		now,
		effects: audit,
		telegram,
		vault,
		mask: vault.mask,
		reply: replyTask(
			telegram.channel,
			audit,
			(run, succeeded) => recordOutcome(db, run, succeeded, now()),
			vault.mask,
			{
				find: (ids) => findImages(db, ids),
				load: async (image) => {
					const object = await env.FILES.get(image.key);
					if (object === null) return null;
					return {
						label: image.label,
						mediaType: image.mediaType,
						bytes: new Uint8Array(await object.arrayBuffer()),
					};
				},
			},
		),
		ownerChat,
		sendToOwner: (key, text) =>
			sendToOwner({ ownerChat, channel: telegram.channel, effects: audit, mask: vault.mask }, key, text),
		syncUi: () => hub.sync(),
		routinesChanged: () => {
			hooks.wakeChanged();
			return hooks.arm();
		},
		approvalOpened: (approval) => approvalOpened(deps, approval),
		approvalClosed: (approval) => approvalClosed(deps, approval),
		conversation: async (id) => (id === main.id ? main : harness.conversation(id, context)),
		createConversation: (mode) =>
			harness.createConversation(
				{ ownership: { kind: "ownerless" }, agent: agent(mode), init: (tx, id) => setMode(tx, id, mode) },
				context,
			),
		applyMode,
		admit,
		submitInput,
		appUrl: new URL(env.BETTER_AUTH_URL).origin,
		mailDomain: env.EMAIL_FROM.split("@").at(-1) ?? "localhost",
		web: exaClient(env),
		google: googleClient(env, ownerId),
		browsers: kernelClient(env, logTiming),
		files: env.FILES,
		browserProfile: await profileName(ownerId),
		browserModel: browserModel(env, access),
		sandbox: hooks.sandbox,
		sandboxDenied: denied,
		previewDomain: previewDomain(env.PREVIEW_DOMAIN, env.BETTER_AUTH_URL),
		devTools: hooks.devTools,
	};
	const built = buildRegistry(deps);
	toolsFor = built.toolsFor;
	harness = await Harness.open(
		await openDurableObjectSqliteStorage(ctx.storage, { prefix: "pi_" }),
		{
			models: access.models,
			registry: built.registry,
			now,
			onWake: (wake) => {
				hooks.wakeChanged();
				void hooks.arm(wake).catch(() => hooks.abort("Alarm write failed"));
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
	void harness.closed.then((end) => {
		hooks.wakeChanged();
		if (end.kind === "failed") hooks.abort("Harness failed");
	});
	main = await harness.root(context, { agent: { model: access.model, thinkingLevel: access.thinkingLevel } });
	hub = webSocketHub(ctx, db, main, now);
	await applyMode(main, "chat");
	return { deps, harness, main, hub, denied, submitInput };
}
