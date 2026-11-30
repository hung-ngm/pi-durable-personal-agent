import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import {
	createRegistry,
	defineExtension,
	GenerationTask,
	hook,
	type PromptInput,
	section,
	ToolTask,
} from "@earendil-works/pi-durable";
import { log } from "../lib/log";
import type { Db } from "./core/db";
import { type MemorySection, modeOf, SECTIONS } from "./core/modes";
import { toolManifest } from "./core/tools";
import { untrusted } from "./core/untrusted";
import { approvalGate } from "./domains/approvals/gate";
import { runBrowserTools } from "./domains/browser/delegate";
import { BROWSER_STATE_TOOLS, browserOperatorTools } from "./domains/browser/operator/tools";
import { calendarTools } from "./domains/google/calendar";
import { contactsTools } from "./domains/google/contacts";
import { gmailTools } from "./domains/google/gmail";
import { personalInfoSection, profileSection, workstreamsSection } from "./domains/memory/recall";
import { memoryTools } from "./domains/memory/tools";
import { ownerTools } from "./domains/owner/tools";
import { routineForConversation } from "./domains/routines/routines";
import { routineTools } from "./domains/routines/tools";
import { allowedHosts } from "./domains/sandbox/hosts";
import { sandboxTools } from "./domains/sandbox/tools";
import { devTools } from "./domains/vault/dev-tools";
import { maskExtension } from "./domains/vault/hooks";
import { vaultTools } from "./domains/vault/tools";
import { webTools } from "./domains/web/tools";
import { COORDINATOR_RULES, OPERATOR_PERSONA, PERSONA, routineRules, sandboxRules } from "./prompts";
import type { AgentDeps } from "./tool-kit";

function stampSendTime(messages: readonly Message[]): readonly Message[] {
	const index = messages.findLastIndex((message) => message.role === "user");
	const user = messages[index];
	if (user?.role !== "user") return messages;
	const stamp = { type: "text" as const, text: `[Sent at ${new Date(user.timestamp).toISOString()}]` };
	const content =
		typeof user.content === "string" ? [{ type: "text" as const, text: user.content }] : user.content;
	return messages.with(index, { ...user, content: [...content, stamp] });
}

function toolTiming() {
	const started = new Map<number, number>();
	return defineExtension({
		name: "tool-timing",
		hooks: [
			hook(ToolTask, {
				beforeTool: (_call, api) => {
					started.set(api.taskId, performance.now());
					return undefined;
				},
				afterTool: (call, _result, api) => {
					const at = started.get(api.taskId);
					started.delete(api.taskId);
					if (at !== undefined) log({ tool: call.name, ms: Math.round(performance.now() - at) });
					return undefined;
				},
			}),
		],
	});
}

export function buildRegistry(deps: AgentDeps) {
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
							? OPERATOR_PERSONA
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
		...runBrowserTools({ ...deps, operatorTools: () => manifest.inMode("browser") }),
		...sandboxTools(deps),
		...browserOperatorTools(deps),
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
