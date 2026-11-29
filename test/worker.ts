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
import { PREVIEW_PROBLEM, type Sandbox, type Session, type Stopped } from "../src/sandbox/user-sandbox";
import type { SaveProblem } from "../src/sandbox/workspace";

export { DirectoryBackupGateway, default, SandboxEgress, UserSandbox } from "../src/worker";

export type ToolCall = { tool: string; args: JsonObject };
export type ScriptStep =
	| string
	| ToolCall
	| { tools: ToolCall[] }
	| { hangUntilAborted: true }
	| { providerError: true };
type Script = { responses: ScriptStep[]; next: number };

export type SandboxStep =
	| {
			exitCode: number;
			output: string;
			cutBytes?: number;
			session?: string;
			saveError?: SaveProblem;
			requests?: string[];
	  }
	| { hang: true }
	| { fail: string };
export type SandboxCall = {
	command: string;
	timeoutSeconds: number;
	background: boolean;
	auditStatus: string | null;
};
type SandboxScript = { steps: SandboxStep[]; next: number };
export type PreviewAnswer = { status: number } | { problem: "unreachable" | "stopped" } | { hang: true };
export type PreviewCall = { url: string; port: string | null; session: string | null };

const fakeSession = (id = "fake-1"): Session => ({ id, startedAt: 1_000 });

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

	protected override sandbox(): Sandbox {
		const { kv, sql } = this.ctx.storage;
		const files = () => kv.get<Record<string, string>>("sandbox-files") ?? {};
		return {
			exec: async (input) => {
				const [audit] = sql
					.exec<{ status: string }>(
						"SELECT status FROM audit WHERE action = 'sandbox_exec' ORDER BY rowid DESC LIMIT 1",
					)
					.toArray();
				kv.put("sandbox-calls", [...this.sandboxCalls(), { ...input, auditStatus: audit?.status ?? null }]);
				const script = kv.get<SandboxScript>("sandbox-script") ?? { steps: [], next: 0 };
				const step = script.steps[script.next] ?? { exitCode: 0, output: "" };
				kv.put("sandbox-script", { ...script, next: script.next + 1 });
				if ("hang" in step) return new Promise(() => undefined);
				if ("fail" in step) throw new Error(step.fail);
				for (const url of step.requests ?? []) await this.egress(new Request(url));
				return {
					session: fakeSession(step.session),
					exitCode: step.exitCode,
					output: step.output,
					cutBytes: step.cutBytes ?? 0,
					saveError: step.saveError ?? null,
				};
			},
			read: async (path) => {
				const text = files()[path];
				return text === undefined
					? { ok: false, error: `ENOENT: no such file, ${path}` }
					: { ok: true, session: fakeSession(), text, cutBytes: 0 };
			},
			write: async (path, content) => {
				kv.put("sandbox-files", { ...files(), [path]: content });
				return { ok: true, session: fakeSession() };
			},
			stop: async () => kv.get<Stopped>("sandbox-stop") ?? { savedBytes: null, error: null },
			status: async () => ({ session: kv.get<Session>("sandbox-session") ?? null, savedAt: null }),
			fetch: async (request) => {
				kv.put("preview-calls", [
					...this.previewCalls(),
					{
						url: request.url,
						port: request.headers.get("x-sandbox-port"),
						session: request.headers.get("x-sandbox-session"),
					},
				]);
				const answer = kv.get<PreviewAnswer>("preview-answer") ?? { status: 200 };
				if ("hang" in answer) return new Promise(() => undefined);
				if ("problem" in answer)
					return new Response("problem", { status: 502, headers: { [PREVIEW_PROBLEM]: answer.problem } });
				return new Response("served", { status: answer.status });
			},
		};
	}

	sandboxSession(session: Session | null): void {
		if (session === null) this.ctx.storage.kv.delete("sandbox-session");
		else this.ctx.storage.kv.put("sandbox-session", session);
	}

	previewAnswer(answer: PreviewAnswer): void {
		this.ctx.storage.kv.put("preview-answer", answer);
	}

	previewCalls(): PreviewCall[] {
		return this.ctx.storage.kv.get<PreviewCall[]>("preview-calls") ?? [];
	}

	sandboxScript(steps: SandboxStep[]): void {
		this.ctx.storage.kv.put("sandbox-script", { steps, next: 0 } satisfies SandboxScript);
	}

	sandboxStop(result: Stopped): void {
		this.ctx.storage.kv.put("sandbox-stop", result);
	}

	sandboxCalls(): SandboxCall[] {
		return this.ctx.storage.kv.get<SandboxCall[]>("sandbox-calls") ?? [];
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
