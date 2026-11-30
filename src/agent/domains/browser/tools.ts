import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	configure,
	type ModelRef,
	SubmissionSettled,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { setMode } from "../../modes";
import { type AgentDeps, appTool, text } from "../../tool-kit";
import { cancelBrowserTask, closeTaskBrowsers, STOPPED } from "./control";
import { findImages, imageReference } from "./images";
import { completeTask, getTask, startAssignment } from "./tasks";
import type { BrowserDeps } from "./worker";
import { computerTool } from "./worker-computer";
import { imageTool } from "./worker-image";
import { lifecycleTools } from "./worker-lifecycle";
import { refTools } from "./worker-ref";
import { vaultFillTool } from "./worker-vault";

export type RunBrowserDeps = Pick<AgentDeps, "db" | "now" | "browsers" | "syncUi" | "approvalClosed"> & {
	browserModel: { model: ModelRef; thinkingLevel: ModelThinkingLevel };
	workerTools(): ToolRegistration[];
};

const SETTLED = "worker";
const TITLE_WORDS = 10;

function titleOf(message: string): string | undefined {
	const first = message.split("\n", 1)[0] ?? "";
	const match = /^Task:\s*(.+)$/u.exec(first.trim());
	const title = match?.[1]?.trim();
	if (title === undefined || title === "" || title.split(/\s+/u).length > TITLE_WORDS) return undefined;
	return title;
}

export function runBrowserTools(deps: RunBrowserDeps) {
	return [
		appTool({
			name: "run_browser",
			modes: ["chat", "routine"],
			risk: "none",
			description:
				"Give one bounded browser assignment to the browser worker and wait for its result. Begin message with `Task: <at most 10 words>`, a blank line, then the full assignment. Pass taskId to continue the same worker with its browser and context.",
			parameters: obj({
				message: str({ minLength: 1, maxLength: 8000 }),
				taskId: opt(str({ minLength: 1, maxLength: 100 })),
			}),
			replay: "safe",
			async execute(args, api, context) {
				const state = await api.readSignal(SubmissionSettled, SETTLED, context);
				if (state !== undefined && "value" in state) {
					const id = await api.memo<string>("task", context);
					if (id === undefined) return text("The browser task id was lost.", true);
					const settled = state.value;
					const task = await getTask(deps.db, id);
					const unanswered = task?.status === "running" && settled.status === "unanswered";
					if (task?.status === "running") {
						const answer =
							settled.status === "done" && settled.type === "input"
								? await api.commit((tx) => tx.entry(settled.answer), context)
								: undefined;
						const reply = answer?.model?.at(-1);
						const words =
							reply?.role === "assistant"
								? reply.content
										.map((part) => (part.type === "text" ? part.text : ""))
										.join("")
										.trim()
								: "";
						await completeTask(
							deps.db,
							id,
							{
								status: "failure",
								message: `The worker ended without a result${settled.status === "unanswered" ? ` (${settled.reason})` : ""}.${words === "" ? "" : ` Its last words: ${words}`}`,
								images: [],
							},
							deps.now(),
						);
					}
					const done = await getTask(deps.db, id);
					if (done === undefined) return text(`Browser task ${id} is missing.`, true);
					if (done.status !== "failure" || unanswered) await closeTaskBrowsers(deps, id);
					await deps.syncUi();
					const status = done.status === "success" ? "success" : "failure";
					const images = (await findImages(deps.db, done.images)).map(imageReference);
					return text(
						[
							`taskId: ${id}\nstatus: ${status}\nmessage: ${done.message ?? STOPPED}`,
							...(images.length === 0
								? []
								: [
										`images (put each line in your reply where the owner should see it):\n${images.join("\n")}`,
									]),
						].join("\n"),
					);
				}

				const title = titleOf(args.message);
				if (title === undefined)
					return text("Begin message with `Task: <a summary of at most 10 words>` on its own line.", true);
				const known = args.taskId === undefined ? undefined : await getTask(deps.db, args.taskId);
				if (args.taskId !== undefined && known === undefined)
					return text(`No browser task has taskId ${args.taskId}. Omit taskId to start a new one.`, true);
				if (known?.status === "running" && (await api.memo<string>("task", context)) !== known.id)
					return text(`Browser task ${known.id} is still running.`, true);
				const id = await api.memo("task", known?.id ?? `b${api.taskId}`, context);
				const existing = known ?? (await getTask(deps.db, id));
				const { model, thinkingLevel } = deps.browserModel;
				const conversationId = await api.commit(async (tx) => {
					const conversation =
						existing?.conversationId ??
						(await tx.createConversation({ ownership: { kind: "ownerless" } })).id;
					await configure(tx, conversation, { model, thinkingLevel, tools: deps.workerTools() });
					await setMode(tx, conversation, "browser");
					return conversation;
				}, context);
				await startAssignment(deps.db, { id, conversationId, title }, deps.now());
				await deps.syncUi();
				const worker = await api.conversation(conversationId, context);
				if (worker === undefined) return text("The browser worker's conversation is missing.", true);
				await worker.submit(
					{
						type: "input",
						content: args.message,
						requestId: `browser:${api.taskId}`,
						notify: { taskId: api.taskId, key: SETTLED },
					},
					context,
				);
				return { sleep: { signals: [SubmissionSettled.key(SETTLED)] } };
			},
			async cancel(_args, api, context) {
				const id = await api.memo<string>("task", context);
				const task = id === undefined ? undefined : await getTask(deps.db, id);
				if (task === undefined) return;
				await cancelBrowserTask(deps, api, task, context);
			},
		}),
	];
}

export const BROWSER_STATE_TOOLS = [
	"manage_browsers",
	"playwright_execute",
	"browser_snapshot",
	"browser_act",
	"computer_action",
	"fill_from_vault",
	"capture_browser_image",
	"complete_browser_task",
];

export function browserWorkerTools(deps: BrowserDeps) {
	const lifecycle = lifecycleTools(deps);
	return [
		lifecycle.manage,
		lifecycle.execute,
		...refTools(deps),
		computerTool(deps),
		vaultFillTool(deps),
		imageTool(deps),
		lifecycle.approval,
		lifecycle.complete,
	];
}
