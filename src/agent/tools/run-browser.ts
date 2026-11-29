import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	configure,
	type ModelRef,
	SubmissionSettled,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { cancelConversationApprovals } from "../approvals/approvals";
import { findImages, imageReference } from "../browser/images";
import { closeSession, openSessions } from "../browser/sessions";
import { completeTask, getTask, startAssignment } from "../browser/tasks";
import type { AgentDeps } from "../harness";
import { setMode } from "../modes";
import { appTool } from "./manifest";
import { text } from "./result";

export type RunBrowserDeps = Pick<
	AgentDeps,
	"db" | "now" | "browsers" | "browserChanged" | "approvalClosed"
> & {
	browserModel: { model: ModelRef; thinkingLevel: ModelThinkingLevel };
	workerTools(): ToolRegistration[];
};

const SETTLED = "worker";
const TITLE_WORDS = 10;
const STOPPED = "The owner stopped this task.";

function titleOf(message: string): string | undefined {
	const first = message.split("\n", 1)[0] ?? "";
	const match = /^Task:\s*(.+)$/u.exec(first.trim());
	const title = match?.[1]?.trim();
	if (title === undefined || title === "" || title.split(/\s+/u).length > TITLE_WORDS) return undefined;
	return title;
}

export async function closeTaskBrowsers(deps: Pick<AgentDeps, "db" | "now" | "browsers">, taskId: string) {
	for (const session of await openSessions(deps.db, taskId)) {
		const deleted = await deps.browsers.delete(session.id);
		if (deleted.ok) await closeSession(deps.db, session.id, deps.now());
	}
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
					await deps.browserChanged();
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
					return conversation;
				}, context);
				await setMode(deps.db, conversationId, "browser");
				await startAssignment(deps.db, { id, conversationId, title }, deps.now());
				await deps.browserChanged();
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
				if (id === undefined || task === undefined) return;
				await completeTask(deps.db, id, { status: "cancelled", message: STOPPED, images: [] }, deps.now());
				const closed = await cancelConversationApprovals(
					deps,
					async (taskId) => (await api.getTask(taskId, context))?.conversationId,
					task.conversationId,
				);
				const worker = await api.conversation(task.conversationId, context);
				await worker?.abort(context);
				await closeTaskBrowsers(deps, id);
				await Promise.allSettled(closed.map((approval) => deps.approvalClosed(approval)));
				await deps.browserChanged();
			},
		}),
	];
}
