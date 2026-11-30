import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, type Models, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { cloudflareAIGatewayProvider } from "@earendil-works/pi-ai/providers/cloudflare-ai-gateway";
import {
	type Conversation,
	defineDoc,
	Harness,
	type ModelRef,
	type Tx,
	type Wake,
} from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import type { ChannelId } from "../../shared/contracts";
import { linkedChatId } from "../auth/telegram-link";
import { telegramClient } from "../channels/telegram";
import { previewDomain } from "../container/preview";
import type { Sandbox } from "../container/protocol";
import { exaClient } from "../integrations/exa";
import { googleClient } from "../integrations/google";
import { kernelClient } from "../integrations/kernel";
import { sha256Hex } from "../lib/encoding";
import { log } from "../lib/log";
import type { Db } from "./core/db";
import { effects, settleInterruptedEffects } from "./core/effects";
import { type Mode, setMode } from "./core/modes";
import { type ReplyInput, replyTask } from "./core/reply";
import { sendToOwner } from "./delivery";
import { type ApprovalNoticeDeps, approvalClosed, approvalOpened } from "./domains/approvals/notices";
import { findImages } from "./domains/browser/images";
import { recordOutcome } from "./domains/routines/routines";
import type { RoutineStartDeps } from "./domains/routines/start";
import { type DeniedHosts, deniedHosts } from "./domains/sandbox/egress";
import type { FollowUp, SetupFollowUpDeps } from "./domains/vault/setups";
import { Vault } from "./domains/vault/vault";
import { buildRegistry } from "./registry";
import type { AgentDeps, BrowserModel } from "./tool-kit";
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

	const reply = replyTask(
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
	);

	const admit = async (conversation: Conversation, input: ReplyInput): Promise<void> => {
		await conversation.commit(async (tx: Tx) => {
			const admitted = await tx.doc(AdmittedInbound, conversation.id);
			if (admitted.seen.includes(input.requestId)) return;
			admitted.seen.push(input.requestId);
			admitted.seen.splice(0, admitted.seen.length - ADMITTED_LIMIT);
			await tx.createTask(reply, input, { ownership: { kind: "conversation" }, background: true });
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
		reply,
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
		browsers: kernelClient(env, log),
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
				log({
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
