import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AgentChange, Conversation, Harness } from "@earendil-works/pi-durable";
import type { Db } from "../db";
import { setMode } from "../modes";
import type { ReplyInput } from "../reply";
import {
	claimRunsToStart,
	conversationOf,
	keepFirstConversation,
	markStarted,
	runRequestId,
} from "./routines";

const context = BACKGROUND_CONTEXT;

export type RoutineStartDeps = {
	db: Db;
	harness: Harness;
	now(): number;
	ownerChat(): Promise<string | null>;
	routineAgent(): AgentChange;
	routineMode(conversation: Conversation): Promise<void>;
	admit(conversation: Conversation, input: ReplyInput): Promise<void>;
};

async function routineConversation(
	deps: RoutineStartDeps,
	routineId: string,
): Promise<Conversation | undefined> {
	const routine = await conversationOf(deps.db, routineId);
	if (routine === undefined) return undefined;
	const existing =
		routine.conversationId === null
			? undefined
			: await deps.harness.conversation(routine.conversationId, context);
	if (existing !== undefined) {
		await deps.routineMode(existing);
		return existing;
	}
	const created = await deps.harness.createConversation(
		{ ownership: { kind: "ownerless" }, agent: deps.routineAgent() },
		context,
	);
	await setMode(deps.db, created.id, "routine");
	const kept = await keepFirstConversation(deps.db, routineId, created.id);
	if (kept === undefined) return undefined;
	if (kept === created.id) return created;
	return (await deps.harness.conversation(kept, context)) ?? created;
}

export async function startDueRuns(deps: RoutineStartDeps): Promise<void> {
	const runs = await claimRunsToStart(deps.db, deps.now());
	if (runs.length === 0) return;
	const chatId = await deps.ownerChat();
	for (const run of runs) {
		const conversation = await routineConversation(deps, run.routineId);
		if (conversation === undefined) continue;
		await deps.admit(conversation, {
			requestId: runRequestId(run),
			content: `Scheduled run of "${run.title}" for ${new Date(run.scheduledAt).toISOString()}.\n\n${run.instruction}`,
			chatId,
			routine: { routineId: run.routineId, scheduledAt: run.scheduledAt },
		});
		await markStarted(deps.db, run, deps.now());
	}
}
