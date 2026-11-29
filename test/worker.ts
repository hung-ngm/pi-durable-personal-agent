import type { JsonObject, JsonValue, Message } from "@earendil-works/pi-ai";
import {
	createModels,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import type { ModelAccess } from "../src/agent/harness";
import { UserAgent as ProductionUserAgent } from "../src/agent/user-agent";

export { default } from "../src/worker";

export type ToolCall = { tool: string; args: JsonObject };
export type ScriptStep =
	| string
	| ToolCall
	| { tools: ToolCall[] }
	| { hangUntilAborted: true }
	| { providerError: true };
type Script = { responses: ScriptStep[]; next: number };

function lastResult(messages: readonly Message[]): string {
	const result = messages.findLast((message) => message.role === "toolResult");
	return result?.role === "toolResult"
		? result.content.map((block) => (block.type === "text" ? block.text : "")).join("")
		: "";
}

function resolved(value: JsonValue, last: string): JsonValue {
	if (typeof value === "string" && value.startsWith("$last:"))
		return new RegExp(value.slice("$last:".length)).exec(last)?.[0] ?? value;
	if (Array.isArray(value)) return value.map((item) => resolved(item, last));
	if (value !== null && typeof value === "object")
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolved(item, last)]));
	return value;
}

const toolCall = (call: ToolCall, messages: readonly Message[]) =>
	fauxToolCall(call.tool, resolved(call.args, lastResult(messages)) as JsonObject);

function step(storage: DurableObjectStorage): FauxResponseStep {
	return (request, options) => {
		storage.kv.put("last-request", JSON.stringify(request.messages));
		const log = storage.kv.get<string[]>("requests") ?? [];
		storage.kv.put("requests", [...log, JSON.stringify(request.messages)]);
		const script = storage.kv.get<Script>("script") ?? { responses: [], next: 0 };
		const next = script.responses[script.next] ?? "unscripted";
		storage.kv.put("script", { ...script, next: script.next + 1 });
		if (typeof next === "string") return fauxAssistantMessage(next);
		if ("tool" in next)
			return fauxAssistantMessage([toolCall(next, request.messages)], { stopReason: "toolUse" });
		if ("tools" in next)
			return fauxAssistantMessage(
				next.tools.map((call) => toolCall(call, request.messages)),
				{ stopReason: "toolUse" },
			);
		if ("providerError" in next)
			return fauxAssistantMessage("", { stopReason: "error", errorMessage: "scripted failure" });
		return new Promise((_resolve, reject) => {
			const abort = () => reject(new DOMException("Request interrupted", "AbortError"));
			if (options?.signal?.aborted) abort();
			else options?.signal?.addEventListener("abort", abort, { once: true });
		});
	};
}

export class UserAgent extends ProductionUserAgent {
	protected override modelAccess(): ModelAccess {
		const faux = fauxProvider({ tokensPerSecond: 200 });
		faux.setResponses(Array.from({ length: 256 }, () => step(this.ctx.storage)));
		const models = createModels();
		models.setProvider(faux.provider);
		return {
			models,
			model: { provider: faux.provider.id, modelId: faux.getModel().id },
			thinkingLevel: "off",
		};
	}

	protected override devTools(): boolean {
		return true;
	}

	protected override now(): number {
		return Date.now() + (this.ctx.storage.kv.get<number>("clock-offset") ?? 0);
	}

	protected override wakeBudgetMs(): number {
		return this.ctx.storage.kv.get<number>("wake-budget") ?? 0;
	}

	waitBudget(ms: number): void {
		this.ctx.storage.kv.put("wake-budget", ms);
	}

	script(responses: ScriptStep[]): void {
		this.ctx.storage.kv.put("script", { responses, next: 0 } satisfies Script);
	}

	requests(): string[] {
		return this.ctx.storage.kv.get<string[]>("requests") ?? [];
	}

	lastRequest(): string {
		return this.ctx.storage.kv.get<string>("last-request") ?? "";
	}

	clock(): number {
		return this.now();
	}

	forgetRoutines(): void {
		this.ctx.storage.sql.exec("DELETE FROM routines");
	}

	travel(ms: number): void {
		this.ctx.storage.kv.put("clock-offset", (this.ctx.storage.kv.get<number>("clock-offset") ?? 0) + ms);
	}
}
