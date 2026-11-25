// The production Worker with one change: UserAgent answers from Pi's faux provider, scripted through storage so a
// new instance continues the script after an eviction. `hang` waits until the request is aborted.
import {
	createModels,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxProvider,
} from "@earendil-works/pi-ai";
import type { ModelAccess } from "../src/agent/harness";
import { UserAgent as ProductionUserAgent } from "../src/agent/user-agent";

export { Sandbox } from "../src/sandbox/sandbox-do";
export { default } from "../src/worker";

type Script = { responses: string[]; next: number };

function step(storage: DurableObjectStorage): FauxResponseStep {
	return (_request, options) => {
		const script = storage.kv.get<Script>("script") ?? { responses: [], next: 0 };
		const text = script.responses[script.next] ?? "unscripted";
		storage.kv.put("script", { ...script, next: script.next + 1 });
		if (text !== "hang") return fauxAssistantMessage(text);
		return new Promise((_resolve, reject) => {
			const abort = () => reject(new DOMException("Request interrupted", "AbortError"));
			if (options?.signal?.aborted) abort();
			else options?.signal?.addEventListener("abort", abort, { once: true });
		});
	};
}

export class UserAgent extends ProductionUserAgent {
	// Runs during the base constructor, before this class's fields exist, so it touches only `ctx`.
	protected override modelAccess(): ModelAccess {
		const faux = fauxProvider({ tokensPerSecond: 200 });
		faux.setResponses(Array.from({ length: 32 }, () => step(this.ctx.storage)));
		const models = createModels();
		models.setProvider(faux.provider);
		return {
			models,
			model: { provider: faux.provider.id, modelId: faux.getModel().id },
			thinkingLevel: "off",
		};
	}

	script(responses: string[]): void {
		this.ctx.storage.kv.put("script", { responses, next: 0 } satisfies Script);
	}
}
