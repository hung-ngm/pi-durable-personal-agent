import { createModels, type Models } from "@earendil-works/pi-ai";
import { cloudflareAIGatewayProvider } from "@earendil-works/pi-ai/providers/cloudflare-ai-gateway";
import { createRegistry, defineExtension, type ModelRef, section } from "@earendil-works/pi-durable";

export type ModelAccess = { models: Models; model: ModelRef };

/** Model calls go through AI Gateway. Pi's provider reads its credentials from these names. */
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
	return { models, model: { provider: "cloudflare-ai-gateway", modelId: env.MODEL } };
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

/** Built per Durable Object instance, never at module scope. Pi does not store it, so every open builds the same one. */
export function buildRegistry() {
	const registry = createRegistry();
	registry.install(persona);
	return registry;
}
