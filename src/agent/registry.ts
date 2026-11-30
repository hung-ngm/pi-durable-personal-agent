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
import type { DomainExtension, SectionKey } from "./core/extension";
import { type Mode, modeOf } from "./core/modes";
import type { ReplyTask } from "./core/reply";
import { toolManifest } from "./core/tools";
import { type ApprovalsDeps, approvalsExtension } from "./domains/approvals";
import { type BrowserDeps, browserExtension } from "./domains/browser";
import { type GoogleDeps, googleExtension } from "./domains/google";
import { type MemoryDeps, memoryExtension } from "./domains/memory";
import { type OwnerToolsDeps, ownerToolsExtension } from "./domains/owner-tools";
import { type RoutinesDeps, routinesExtension } from "./domains/routines";
import { type SandboxDeps, sandboxExtension } from "./domains/sandbox";
import { devToolsExtension, type VaultDeps, vaultExtension } from "./domains/vault";
import { type WebDeps, webExtension } from "./domains/web";
import { PERSONA } from "./prompts";

export type AgentDeps = ApprovalsDeps &
	BrowserDeps &
	GoogleDeps &
	MemoryDeps &
	OwnerToolsDeps &
	RoutinesDeps &
	SandboxDeps &
	VaultDeps &
	WebDeps & { reply: ReplyTask; devTools: boolean };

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

const SECTIONS: readonly { key: SectionKey; modes: readonly Mode[]; tag: boolean }[] = [
	{ key: "persona", modes: ["chat", "routine", "browser"], tag: false },
	{ key: "personal_info", modes: ["chat", "routine", "browser"], tag: true },
	{ key: "profile", modes: ["chat", "routine"], tag: true },
	{ key: "workstreams", modes: ["chat"], tag: true },
	{ key: "routine", modes: ["routine"], tag: true },
	{ key: "sandbox", modes: ["chat", "routine"], tag: true },
];

const persona: DomainExtension = {
	name: "persona",
	sections: { persona: ({ mode }) => (mode === "browser" ? undefined : PERSONA) },
};

function promptSections(deps: AgentDeps, extensions: readonly DomainExtension[]) {
	return SECTIONS.map(({ key, modes, tag }) => {
		const renders = extensions.flatMap((extension) => extension.sections?.[key] ?? []);
		return section(
			key,
			async (input: PromptInput, context: Context) => {
				const mode = await modeOf(deps.db, input.read, input.conversationId, context);
				if (!modes.includes(mode)) return undefined;
				const view = { mode, conversationId: input.conversationId };
				const parts = (await Promise.all(renders.map((render) => render(view)))).filter(
					(part) => part !== undefined,
				);
				return parts.length === 0 ? undefined : parts.join("\n\n");
			},
			{ tag },
		);
	});
}

export function buildRegistry(deps: AgentDeps) {
	const tooled = [
		memoryExtension(deps),
		routinesExtension(deps),
		ownerToolsExtension(deps),
		vaultExtension(deps),
		webExtension(deps),
		googleExtension(deps),
		browserExtension({ ...deps, operatorTools: () => manifest.inMode("browser") }),
		sandboxExtension(deps),
		...(deps.devTools ? [devToolsExtension(deps)] : []),
	];
	const manifest = toolManifest(tooled.flatMap((extension) => extension.tools ?? []));
	const extensions = [
		...tooled,
		approvalsExtension({ ...deps, mask: deps.vault.mask, riskOf: manifest.riskOf }),
	];

	const registry = createRegistry();
	registry.install(
		defineExtension({
			name: "persona",
			sections: promptSections(deps, [persona, ...extensions]),
			hooks: [
				hook(GenerationTask, {
					beforeRequest: ({ messages }) => ({ messages: stampSendTime(messages) }),
				}),
			],
		}),
	);
	registry.install(defineExtension({ name: "replies", tasks: [deps.reply] }));
	registry.install(toolTiming());
	for (const extension of extensions)
		registry.install(
			defineExtension({
				name: extension.name,
				tools: (extension.tools ?? []).map((entry) => entry.tool),
				hooks: extension.hooks ?? [],
			}),
		);
	return { registry, toolsFor: manifest.inMode };
}
