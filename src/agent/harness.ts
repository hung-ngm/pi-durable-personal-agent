import { createModels, type Models, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { cloudflareAIGatewayProvider } from "@earendil-works/pi-ai/providers/cloudflare-ai-gateway";
import { createRegistry, defineExtension, type ModelRef, section } from "@earendil-works/pi-durable";
import type { ReplyTask } from "./reply";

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

const persona = defineExtension({
	name: "persona",
	sections: [
		section(
			"persona",
			() =>
				"You are the owner's personal assistant. Answer directly and briefly. Say so when you do not know something.",
			{ tag: false },
		),
	],
});

export function buildRegistry(deps: { reply: ReplyTask }) {
	const registry = createRegistry();
	registry.install(persona);
	registry.install(defineExtension({ name: "replies", tasks: [deps.reply] }));
	return registry;
}
