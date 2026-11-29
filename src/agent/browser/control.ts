import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import { cancelConversationApprovals } from "../approvals/approvals";
import type { AgentDeps } from "../harness";
import { closeSession, openSessions } from "./sessions";
import { type BrowserTask, completeTask, getTask } from "./tasks";

const LIVE_VIEW_SECONDS = 600;
export const STOPPED = "The owner stopped this task.";

type ControlDeps = Pick<AgentDeps, "db" | "now" | "browsers" | "approvalClosed" | "browserChanged">;

type Pi = {
	getTask(id: TaskId, context: Context): Promise<{ conversationId?: ConversationId } | undefined>;
	conversation(
		id: ConversationId,
		context: Context,
	): Promise<{ abort(context: Context): Promise<void> } | undefined>;
};

export async function closeTaskBrowsers(deps: Pick<AgentDeps, "db" | "now" | "browsers">, taskId: string) {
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
	const worker = await pi.conversation(task.conversationId, context);
	await worker?.abort(context);
	await closeTaskBrowsers(deps, task.id);
	await Promise.allSettled(closed.map((approval) => deps.approvalClosed(approval)));
	await deps.browserChanged();
}

export async function stopBrowserTask(deps: ControlDeps, pi: Pi, taskId: string, context: Context) {
	const task = await getTask(deps.db, taskId);
	if (task === undefined) return false;
	if (task.status === "running") {
		await cancelBrowserTask(deps, pi, task, context);
		return true;
	}
	await closeTaskBrowsers(deps, taskId);
	await deps.browserChanged();
	return true;
}

export async function browserLiveView(
	deps: Pick<AgentDeps, "db" | "now" | "browsers" | "browserChanged">,
	taskId: string,
): Promise<{ url: string } | { error: string }> {
	const [session] = await openSessions(deps.db, taskId);
	if (session === undefined) return { error: "This task has no open browser." };
	const minted = await deps.browsers.liveView(session.id, LIVE_VIEW_SECONDS);
	if (minted.ok) return { url: minted.value };
	if (minted.error === "not_found") {
		await closeSession(deps.db, session.id, deps.now());
		await deps.browserChanged();
		return { error: "This browser has closed." };
	}
	return { error: "Kernel did not open a live view. Try again." };
}
