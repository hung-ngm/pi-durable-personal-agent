import type { Context } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	type ConversationId,
	configure,
	type ModelRef,
	SubmissionSettled,
	type TaskId,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import type { Browsers } from "../../../integrations/kernel";
import type { Db } from "../../core/db";
import { setMode } from "../../core/modes";
import { appTool, text } from "../../core/tools";
import { type Approval, cancelConversationApprovals } from "../approvals";
import { findImages, imageReference } from "./images";
import { closeSession, openSessions } from "./sessions";
import { type BrowserTask, completeTask, getTask, startAssignment } from "./tasks";

const LIVE_VIEW_SECONDS = 600;
export const STOPPED = "The owner stopped this task.";

export type BrowserModel = { model: ModelRef; thinkingLevel: ModelThinkingLevel };

type ControlDeps = {
	db: Db;
	now(): number;
	browsers: Browsers;
	approvalClosed(approval: Approval): Promise<void>;
	syncUi(): Promise<void>;
};

type Pi = {
	getTask(id: TaskId, context: Context): Promise<{ conversationId?: ConversationId } | undefined>;
	conversation(
		id: ConversationId,
		context: Context,
	): Promise<{ abort(context: Context): Promise<void> } | undefined>;
};

export async function closeTaskBrowsers(deps: Pick<ControlDeps, "db" | "now" | "browsers">, taskId: string) {
	await Promise.all(
		(await openSessions(deps.db, taskId)).map(async (session) => {
			const deleted = await deps.browsers.delete(session.id);
			if (deleted.ok) await closeSession(deps.db, session.id, deps.now());
		}),
	);
}

export async function cancelBrowserTask(deps: ControlDeps, pi: Pi, task: BrowserTask, context: Context) {
	await completeTask(deps.db, task.id, { status: "cancelled", message: STOPPED, images: [] }, deps.now());
	const closed = await cancelConversationApprovals(
		deps,
		async (id) => (await pi.getTask(id, context))?.conversationId,
		task.conversationId,
	);
	const operator = await pi.conversation(task.conversationId, context);
	await operator?.abort(context);
	await closeTaskBrowsers(deps, task.id);
	await Promise.allSettled(closed.map((approval) => deps.approvalClosed(approval)));
	await deps.syncUi();
}

export async function stopBrowserTask(deps: ControlDeps, pi: Pi, taskId: string, context: Context) {
	const task = await getTask(deps.db, taskId);
	if (task === undefined) return false;
	if (task.status === "running") {
		await cancelBrowserTask(deps, pi, task, context);
		return true;
	}
	await closeTaskBrowsers(deps, taskId);
	await deps.syncUi();
	return true;
}

export async function browserLiveView(
	deps: Pick<ControlDeps, "db" | "now" | "browsers" | "syncUi">,
	taskId: string,
): Promise<{ url: string } | { error: string }> {
	const [session] = await openSessions(deps.db, taskId);
	if (session === undefined) return { error: "This task has no open browser." };
	const minted = await deps.browsers.liveView(session.id, LIVE_VIEW_SECONDS);
	if (minted.ok) return { url: minted.value };
	if (minted.error === "not_found") {
		await closeSession(deps.db, session.id, deps.now());
		await deps.syncUi();
		return { error: "This browser has closed." };
	}
	return { error: "Kernel did not open a live view. Try again." };
}

export type RunBrowserDeps = ControlDeps & {
	browserModel: BrowserModel;
	operatorTools(): ToolRegistration[];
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
					await configure(tx, conversation, { model, thinkingLevel, tools: deps.operatorTools() });
					await setMode(tx, conversation, "browser");
					return conversation;
				}, context);
				await startAssignment(deps.db, { id, conversationId, title }, deps.now());
				await deps.syncUi();
				const operator = await api.conversation(conversationId, context);
				if (operator === undefined) return text("The browser worker's conversation is missing.", true);
				await operator.submit(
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
