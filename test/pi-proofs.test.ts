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
	createRegistry,
	defineExtension,
	defineSignal,
	defineTool,
	Harness,
	hook,
	LiveDoc,
	type TaskId,
	type ToolRegistration,
	ToolTask,
} from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { bool, obj } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import { inputChannel } from "../src/agent/intake";
import { modelView, until } from "./helpers";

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
