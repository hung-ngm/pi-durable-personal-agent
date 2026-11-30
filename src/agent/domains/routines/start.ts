import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import type { Db } from "#agent/core/db";
import type { Mode } from "#agent/core/modes";
import type { ReplyInput } from "#agent/core/reply";
import {
	claimRunsToStart,
	conversationOf,
	keepFirstConversation,
	markStarted,
	runRequestId,
} from "./routines";

export type RoutineStartDeps = {
	db: Db;
	now(): number;
	ownerChat(): Promise<string | null>;
	conversation(id: ConversationId): Promise<Conversation | undefined>;
	createConversation(mode: Mode): Promise<Conversation>;
	applyMode(conversation: Conversation, mode: Mode): Promise<void>;
	admit(conversation: Conversation, input: ReplyInput): Promise<void>;
};

async function routineConversation(
	deps: RoutineStartDeps,
	routineId: string,
): Promise<Conversation | undefined> {
	const routine = await conversationOf(deps.db, routineId);
	if (routine === undefined) return undefined;
	const existing =
		routine.conversationId === null ? undefined : await deps.conversation(routine.conversationId);
	if (existing !== undefined) {
		await deps.applyMode(existing, "routine");
		return existing;
	}
	const created = await deps.createConversation("routine");
	const kept = await keepFirstConversation(deps.db, routineId, created.id);
	if (kept === undefined) return undefined;
	if (kept === created.id) return created;
	return (await deps.conversation(kept)) ?? created;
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
