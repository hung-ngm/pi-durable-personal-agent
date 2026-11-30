import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	createModels,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type Message,
	type Context as RequestContext,
} from "@earendil-works/pi-ai";
import {
	type ConversationId,
	configure,
	createRegistry,
	defineExtension,
	defineSignal,
	defineTool,
	Harness,
	hook,
	LiveDoc,
	SubmissionSettled,
	type TaskId,
	type ToolRegistration,
	ToolTask,
} from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import { inputChannel } from "../../src/agent/core/inbound";
import { modelView } from "../support/agent";
import { until } from "../support/wait";

const context = BACKGROUND_CONTEXT;

type Seen = { tools: string[]; messages: Message[] };

function scripted(calls: string[], seen: Seen[]) {
	const faux = fauxProvider({ tokensPerSecond: 1_000 });
	const step: FauxResponseStep = (request: RequestContext) => {
		seen.push({ tools: modelView(request.messages).tools, messages: request.messages });
		const name = calls.shift();
		return name === undefined || name === ""
			? fauxAssistantMessage("done")
			: fauxAssistantMessage([fauxToolCall(name, {})], { stopReason: "toolUse" });
	};
	faux.setResponses(Array.from({ length: 32 }, () => step));
	const models = createModels();
	models.setProvider(faux.provider);
	return { models, model: { provider: faux.provider.id, modelId: faux.getModel().id } };
}

function toolResults(seen: Seen[]): string[] {
	return seen
		.flatMap((request) => request.messages)
		.filter((message) => message.role === "toolResult")
		.map((message) => message.content.map((part) => (part.type === "text" ? part.text : "")).join(""));
}

function registry(tools: ToolRegistration[]) {
	const built = createRegistry();
	built.install(defineExtension({ name: "proof", tools }));
	return built;
}

const plain = (name: string, runs: string[]) =>
	defineTool({
		name,
		description: name,
		parameters: obj({}),
		async execute() {
			runs.push(name);
			return { output: [{ type: "text", text: `${name} ran` }] };
		},
	});

describe("Pi AgentState.tools", () => {
	it("hides a tool left out of the list, refuses a call to it, and configure() applies the list to an existing conversation", async () => {
		await runInDurableObject(env.USER_AGENT.getByName("proof-tools"), async (_instance, state) => {
			const runs: string[] = [];
			const seen: Seen[] = [];
			const { models, model } = scripted(["hidden"], seen);
			const visible = plain("visible", runs);
			const hidden = plain("hidden", runs);
			const storage = await openDurableObjectSqliteStorage(state.storage, { prefix: "proof_tools_" });
			const harness = await Harness.open(storage, { models, registry: registry([visible, hidden]) }, context);
			harness.resume();

			const existing = await harness.createConversation(
				{ ownership: { kind: "ownerless" }, agent: { model } },
				context,
			);
			const offered = async () => (await existing.agent(context)).tools.map((tool) => tool.name);
			expect(await offered()).toEqual(["visible", "hidden"]);
			await existing.configure({ tools: [visible] }, context);
			expect(await offered()).toEqual(["visible"]);

			await existing.submit({ type: "input", content: "go" }, context);
			await until(() => seen.length >= 2);
			expect(seen[0]?.tools).toEqual(["visible"]);
			expect(runs).toEqual([]);
			expect(toolResults(seen)).toEqual([expect.stringContaining("[error] Tool hidden is not available")]);
			await harness.close(context);
		});
	});
});

describe("Pi api.memo", () => {
	it("returns the first value when Pi reruns a replay-safe tool after a crash", async () => {
		await runInDurableObject(env.USER_AGENT.getByName("proof-memo"), async (_instance, state) => {
			const memos: string[] = [];
			const seen: Seen[] = [];
			const { models, model } = scripted(["work"], seen);
			let block = true;
			let started!: () => void;
			const blocked = new Promise<void>((resolve) => {
				started = resolve;
			});
			const work = defineTool({
				name: "work",
				description: "work",
				parameters: obj({}),
				replay: "safe",
				async execute(_args, api, callContext) {
					memos.push(await api.memo("operation", crypto.randomUUID(), callContext));
					if (block) {
						started();
						await new Promise((_resolve, reject) =>
							callContext.abortSignal?.addEventListener("abort", reject, { once: true }),
						);
					}
					return { output: [{ type: "text", text: `operation ${memos.at(-1)}` }] };
				},
			});
			const open = async () => {
				const storage = await openDurableObjectSqliteStorage(state.storage, { prefix: "proof_memo_" });
				const harness = await Harness.open(storage, { models, registry: registry([work]) }, context);
				harness.resume();
				return harness;
			};

			const first = await open();
			const conversation = await first.root(context, { agent: { model } });
			await conversation.submit({ type: "input", content: "go" }, context);
			await blocked;
			await first.close(context);

			block = false;
			const second = await open();
			await until(() => toolResults(seen).length > 0);
			expect(memos).toHaveLength(2);
			expect(memos[1]).toBe(memos[0]);
			expect(toolResults(seen)).toEqual([`operation ${memos[0]}`]);
			await second.close(context);
		});
	});
});

describe("Pi beforeTool sleep", () => {
	it("survives a reopen, runs the gated call once after the signal, then runs the follow-up queued behind it", async () => {
		const stub = env.USER_AGENT.getByName("proof-gate");
		const runs: string[] = [];
		const seen: Seen[] = [];
		const Decision = defineSignal({ name: "proof.decision", version: 1, schema: obj({ allow: bool() }) });
		const gate = defineExtension({
			name: "gate",
			hooks: [
				hook(ToolTask, {
					beforeTool: async (call, api, hookContext) => {
						if (call.name !== "risky") return undefined;
						const state = await api.readSignal(Decision, "k", hookContext);
						const until = await api.memo("until", api.now() + 60_000, hookContext);
						if (state === undefined) return { sleep: { signals: [Decision.key("k")], until } };
						return "value" in state && state.value.allow ? undefined : { block: "no" };
					},
				}),
			],
		});
		const open = async (state: DurableObjectState, calls: string[]) => {
			const { models, model } = scripted(calls, seen);
			const built = registry([plain("risky", runs)]);
			built.install(gate);
			const storage = await openDurableObjectSqliteStorage(state.storage, { prefix: "proof_gate_" });
			const harness = await Harness.open(storage, { models, registry: built }, context);
			harness.resume();
			return { harness, conversation: await harness.root(context, { agent: { model } }) };
		};

		const taskId = await runInDurableObject(stub, async (_instance, state) => {
			const { harness, conversation } = await open(state, ["risky"]);
			await conversation.submit({ type: "input", content: "go" }, context);
			let parked: TaskId | undefined;
			while (parked === undefined) {
				await new Promise((resolve) => setTimeout(resolve, 20));
				const live = await harness.snapshot(LiveDoc, conversation.id, context);
				parked = live?.tools?.find((slot) => slot.status === "sleeping")?.taskId;
			}
			await conversation.submit({ type: "input", content: "queued while parked" }, context);
			await harness.close(context);
			return parked;
		});
		expect(runs).toEqual([]);
		await evictDurableObject(stub);

		await runInDurableObject(stub, async (_instance, state) => {
			const { harness } = await open(state, []);
			expect(await harness.signal(taskId, Decision, "k", { allow: true }, context)).toBe("delivered");
			await until(() =>
				seen.some((request) => JSON.stringify(request.messages).includes("queued while parked")),
			);
			expect(runs).toEqual(["risky"]);
			await harness.close(context);
		});
	});
});

describe("inputChannel", () => {
	it("names the channel of the input a run answers, also for a follow-up from the other channel queued behind a park", async () => {
		await runInDurableObject(env.USER_AGENT.getByName("proof-channel"), async (_instance, state) => {
			const seen: Seen[] = [];
			const { models, model } = scripted(["where", "", "where"], seen);
			const Release = defineSignal({ name: "proof.release", version: 1, schema: obj({ go: bool() }) });
			const where = defineTool({
				name: "where",
				description: "where",
				parameters: obj({}),
				async execute(_args, api, callContext) {
					return { output: [{ type: "text", text: `channel ${await inputChannel(api, callContext)}` }] };
				},
			});
			const built = registry([where]);
			built.install(
				defineExtension({
					name: "hold",
					hooks: [
						hook(ToolTask, {
							beforeTool: async (_call, api, hookContext) =>
								(await api.readSignal(Release, "k", hookContext)) === undefined
									? { sleep: { signals: [Release.key("k")] } }
									: undefined,
						}),
					],
				}),
			);
			const storage = await openDurableObjectSqliteStorage(state.storage, { prefix: "proof_channel_" });
			const harness = await Harness.open(storage, { models, registry: built }, context);
			harness.resume();
			const conversation = await harness.root(context, { agent: { model } });
			const parked = async () => {
				for (;;) {
					await new Promise((resolve) => setTimeout(resolve, 20));
					const live = await harness.snapshot(LiveDoc, conversation.id, context);
					const slot = live?.tools?.find((candidate) => candidate.status === "sleeping");
					if (slot?.taskId !== undefined) return slot.taskId;
				}
			};
			const input = (content: string, channel: string) => ({
				type: "input" as const,
				content,
				requestId: content,
				entry: { kind: "app.message", data: { inbound: `${channel}:${content}`, channel } },
			});

			await conversation.submit(input("from-web", "web"), context);
			const first = await parked();
			await conversation.submit(input("from-telegram", "telegram"), context);
			await harness.signal(first, Release, "k", { go: true }, context);
			const second = await parked();
			await harness.signal(second, Release, "k", { go: true }, context);
			const latest = () => toolResults(seen.slice(-1));
			await until(() => latest().length === 2);
			expect(latest()).toEqual(["channel web", "channel telegram"]);
			await harness.close(context);
		});
	});
});

type Step = { tool: string; args: Record<string, string> } | string;

function stepped(steps: Step[], seen: Seen[]) {
	const faux = fauxProvider({ tokensPerSecond: 1_000 });
	const step: FauxResponseStep = (request: RequestContext) => {
		seen.push({ tools: modelView(request.messages).tools, messages: request.messages });
		const next = steps.shift() ?? "unscripted";
		return typeof next === "string"
			? fauxAssistantMessage(next)
			: fauxAssistantMessage([fauxToolCall(next.tool, next.args)], { stopReason: "toolUse" });
	};
	faux.setResponses(Array.from({ length: 32 }, () => step));
	const models = createModels();
	models.setProvider(faux.provider);
	return { models, model: { provider: faux.provider.id, modelId: faux.getModel().id } };
}

const DelegateParameters = obj({ message: str(), taskId: opt(str()) });

function delegateTool(
	workers: DurableObjectStorage,
	model: { provider: string; modelId: string },
	workerTools: () => ToolRegistration[],
) {
	return defineTool({
		name: "delegate",
		description: "delegate",
		parameters: DelegateParameters,
		replay: "safe",
		async execute({ message, taskId }, api, ctx) {
			const state = await api.readSignal(SubmissionSettled, "answered", ctx);
			if (state !== undefined && "value" in state) {
				const settled = state.value;
				if (settled.status !== "done" || settled.type !== "input")
					return {
						output: [
							{
								type: "text",
								text: `worker ended ${settled.status} ${"reason" in settled ? settled.reason : ""}`,
							},
						],
						isError: true,
					};
				const id = await api.memo<string>("task", ctx);
				const answer = await api.commit((tx) => tx.entry(settled.answer), ctx);
				const reply = answer?.model?.[0];
				const words =
					reply?.role === "assistant"
						? reply.content.map((part) => (part.type === "text" ? part.text : "")).join("")
						: "";
				return { output: [{ type: "text", text: `task ${id}: ${words}` }] };
			}
			const id = await api.memo("task", taskId ?? `t${api.taskId}`, ctx);
			const known = workers.kv.get<ConversationId>(`worker:${id}`);
			const conversationId =
				known ??
				(await api.commit(async (tx) => {
					const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
					await configure(tx, created.id, { model, tools: workerTools() });
					return created.id;
				}, ctx));
			workers.kv.put(`worker:${id}`, conversationId);
			const worker = await api.conversation(conversationId, ctx);
			if (worker === undefined) throw new Error("worker conversation is missing");
			await worker.submit(
				{
					type: "input",
					content: message,
					requestId: `browser:${api.taskId}`,
					notify: { taskId: api.taskId, key: "answered" },
				},
				ctx,
			);
			return { sleep: { signals: [SubmissionSettled.key("answered")] } };
		},
	});
}

describe("Pi worker conversation behind a parked tool", () => {
	it("continues the same worker on a second call with its task id, and the worker sees its earlier turns", async () => {
		await runInDurableObject(env.USER_AGENT.getByName("proof-worker-continue"), async (_instance, state) => {
			const runs: string[] = [];
			const seen: Seen[] = [];
			const { models, model } = stepped(
				[
					{ tool: "delegate", args: { message: "first assignment" } },
					"worker answer one",
					"coordinator one",
					{ tool: "delegate", args: { message: "second assignment", taskId: "t-known" } },
					"worker answer two",
					"coordinator two",
				],
				seen,
			);
			const look = plain("look", runs);
			const built = registry([delegateTool(state.storage, model, () => [look]), look]);
			const storage = await openDurableObjectSqliteStorage(state.storage, { prefix: "proof_continue_" });
			const harness = await Harness.open(storage, { models, registry: built }, context);
			harness.resume();
			const root = await harness.root(context, { agent: { model } });

			await (await root.submit({ type: "input", content: "go", requestId: "one" }, context)).wait(context);
			const first = toolResults(seen).find((result) => result.startsWith("task ")) ?? "";
			const firstId = first.slice(5, first.indexOf(":"));
			expect(toolResults(seen)).toEqual([`task ${firstId}: worker answer one`]);
			state.storage.kv.put("worker:t-known", state.storage.kv.get<ConversationId>(`worker:${firstId}`));

			await (await root.submit({ type: "input", content: "again", requestId: "two" }, context)).wait(context);
			const workerSecond = seen[4] ?? { tools: [], messages: [] };
			const text = JSON.stringify(workerSecond.messages);
			expect(text).toContain("first assignment");
			expect(text).toContain("worker answer one");
			expect(text).toContain("second assignment");
			expect(text).not.toContain("coordinator one");
			expect(workerSecond.tools).toEqual(["look"]);
			expect(toolResults(seen.slice(-1))).toContain("task t-known: worker answer two");
			await harness.close(context);
		});
	});

	it("keeps the coordinator parked while the worker parks on an approval, survives an eviction, and resumes both", async () => {
		const stub = env.USER_AGENT.getByName("proof-worker-approval");
		const runs: string[] = [];
		const seen: Seen[] = [];
		const Decision = defineSignal({
			name: "proof.worker-decision",
			version: 1,
			schema: obj({ allow: bool() }),
		});
		const gate = defineExtension({
			name: "gate",
			hooks: [
				hook(ToolTask, {
					beforeTool: async (call, api, hookContext) => {
						if (call.name !== "risky") return undefined;
						const decided = await api.readSignal(Decision, "k", hookContext);
						if (decided === undefined) return { sleep: { signals: [Decision.key("k")] } };
						return "value" in decided && decided.value.allow ? undefined : { block: "no" };
					},
				}),
			],
		});
		const open = async (state: DurableObjectState, steps: Step[]) => {
			const { models, model } = stepped(steps, seen);
			const risky = plain("risky", runs);
			const built = registry([delegateTool(state.storage, model, () => [risky]), risky]);
			built.install(gate);
			const storage = await openDurableObjectSqliteStorage(state.storage, { prefix: "proof_approval_" });
			const harness = await Harness.open(storage, { models, registry: built }, context);
			harness.resume();
			return { harness, root: await harness.root(context, { agent: { model } }) };
		};

		const parked = await runInDurableObject(stub, async (_instance, state) => {
			const { harness, root } = await open(state, [
				{ tool: "delegate", args: { message: "buy it" } },
				{ tool: "risky", args: {} },
			]);
			await root.submit({ type: "input", content: "go", requestId: "go" }, context);
			let workerTask: TaskId | undefined;
			let coordinator: string | undefined;
			while (workerTask === undefined) {
				await new Promise((resolve) => setTimeout(resolve, 20));
				const workerId = [...state.storage.kv.list<ConversationId>({ prefix: "worker:" })][0]?.[1];
				if (workerId === undefined) continue;
				const live = await harness.snapshot(LiveDoc, workerId, context);
				workerTask = live?.tools?.find((slot) => slot.status === "sleeping")?.taskId;
				coordinator = (await harness.snapshot(LiveDoc, root.id, context))?.tools?.[0]?.status;
			}
			await harness.close(context);
			return { workerTask, coordinator };
		});
		expect(parked.coordinator).toBe("sleeping");
		expect(runs).toEqual([]);
		await evictDurableObject(stub);

		await runInDurableObject(stub, async (_instance, state) => {
			const { harness } = await open(state, ["bought", "the worker bought it"]);
			expect(await harness.signal(parked.workerTask, Decision, "k", { allow: true }, context)).toBe(
				"delivered",
			);
			await until(() => toolResults(seen.slice(-1)).some((text) => text.endsWith(": bought")));
			expect(runs).toEqual(["risky"]);
			await harness.close(context);
		});
	});
});
