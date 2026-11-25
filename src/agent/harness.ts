import { createModels, type Message, type Models, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { cloudflareAIGatewayProvider } from "@earendil-works/pi-ai/providers/cloudflare-ai-gateway";
import {
	createRegistry,
	defineExtension,
	GenerationTask,
	hook,
	type ModelRef,
	section,
} from "@earendil-works/pi-durable";
import type { Db } from "./db";
import { memorySection, readMemory } from "./memory/memory";
import type { ReplyTask } from "./reply";
import { routineForConversation } from "./routines/routines";
import { memoryTools } from "./tools/memory";
import { ownerTools } from "./tools/owner";
import { routineTools } from "./tools/routines";

export type ModelAccess = { models: Models; model: ModelRef; thinkingLevel: ModelThinkingLevel };

export function gatewayModels(env: Env): ModelAccess {
	const values: Record<string, string> = {
		CLOUDFLARE_API_KEY: env.CF_AIG_TOKEN,
		CLOUDFLARE_ACCOUNT_ID: env.AI_GATEWAY_ACCOUNT_ID,
		CLOUDFLARE_GATEWAY_ID: env.AI_GATEWAY_ID,
	};
	const models = createModels({
		authContext: { env: async (name) => values[name] || undefined, fileExists: async () => false },
	});
	models.setProvider(cloudflareAIGatewayProvider());
	// Opus 5.5 rejects disabled thinking, though Pi 1.6.0's catalog lists "off" for it, so never send "off".
	return { models, model: { provider: "cloudflare-ai-gateway", modelId: env.MODEL }, thinkingLevel: "low" };
}

export type SendOutcome = "sent" | "telegram_not_linked" | string;

export type AgentDeps = {
	db: Db;
	now(): number;
	reply: ReplyTask;
	sendToOwner(text: string): Promise<SendOutcome>;
	routinesChanged(): Promise<void>;
};

function stampSendTime(messages: readonly Message[]): readonly Message[] {
	const index = messages.findLastIndex((message) => message.role === "user");
	const user = messages[index];
	if (user?.role !== "user") return messages;
	const stamp = { type: "text" as const, text: `[Sent at ${new Date(user.timestamp).toISOString()}]` };
	const content =
		typeof user.content === "string" ? [{ type: "text" as const, text: user.content }] : user.content;
	return messages.with(index, { ...user, content: [...content, stamp] });
}

export function buildRegistry(deps: AgentDeps) {
	const registry = createRegistry();
	registry.install(
		defineExtension({
			name: "persona",
			sections: [
				section(
					"persona",
					() =>
						"You are the owner's personal assistant. Answer directly and briefly. Say so when you do not know something.",
					{ tag: false },
				),
				section("memory", async () => memorySection(await readMemory(deps.db))),
				section("routine", async (input) => {
					const routine = await routineForConversation(deps.db, input.conversationId);
					if (routine === undefined) return undefined;
					return `This conversation runs the owner's scheduled routine "${routine.title}". Nobody is watching it. Your final reply in each run is sent to the owner on Telegram, so make it the message itself. Use ask_user if you need the owner's input to continue.`;
				}),
			],
			hooks: [
				hook(GenerationTask, {
					beforeRequest: ({ messages }) => ({ messages: stampSendTime(messages) }),
				}),
			],
		}),
	);
	registry.install(
		defineExtension({
			name: "assistant",
			tools: [...memoryTools(deps), ...routineTools(deps), ...ownerTools(deps)],
		}),
	);
	registry.install(defineExtension({ name: "replies", tasks: [deps.reply] }));
	return registry;
}
