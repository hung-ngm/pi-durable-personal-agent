import type { SqliteExecutor } from "@earendil-works/chord/sqlite";
import type { ConversationId } from "@earendil-works/pi-durable";
import { compile, lit, num, obj, oneOf, type Schema, str, union } from "@earendil-works/pi-schema";
import type { MissedRunRule, Routine, Timing } from "../../../../shared/contracts";
import type { Db } from "../../core/db";
import { latestRun, nextRun } from "./timing";

export const MISSED_AFTER_MS = 5 * 60_000;
export const PAUSE_AFTER_FAILURES_IN_A_ROW = 10;
export const STALE_RUN_MS = 6 * 60 * 60_000;

export type ClaimedRun = {
	routineId: string;
	scheduledAt: number;
	title: string;
	instruction: string;
};

type RoutineRow = Omit<Routine, "timing"> & { timing: string };

const SELECT_ROUTINE =
	"SELECT id, title, instruction, timing, missed, status, next_run_at AS nextRunAt, failures FROM routines";

function scheduledAtToStart(routine: Routine, now: number): number | undefined {
	const dueAt = routine.nextRunAt ?? now;
	if (now - dueAt <= MISSED_AFTER_MS) return dueAt;
	return routine.missed === "run_once" ? latestRun(routine.timing, now) : undefined;
}

const StoredTimingSchema: Schema<Timing> = union([
	obj({ kind: lit("once"), at: num() }),
	obj({ kind: lit("interval"), anchoredAt: num(), everyMinutes: num() }),
	obj({ kind: lit("calendar"), repeat: oneOf(["daily", "weekdays"]), time: str(), tz: str() }),
	obj({ kind: lit("calendar"), repeat: lit("weekly"), weekday: num(), time: str(), tz: str() }),
]);

const storedTiming = compile(StoredTimingSchema);

function toRoutine(row: RoutineRow): Routine {
	const timing: unknown = JSON.parse(row.timing);
	if (!storedTiming.check(timing)) throw new Error(`Routine ${row.id} has invalid stored timing`);
	return { ...row, timing };
}

export async function createRoutine(
	db: Db,
	routine: { id: string; title: string; instruction: string; timing: Timing; missed: MissedRunRule },
	now: number,
): Promise<Routine> {
	const next = nextRun(routine.timing, now) ?? null;
	return db.transaction(async (tx) => {
		await tx.run(
			"INSERT OR IGNORE INTO routines (id, title, instruction, timing, missed, status, next_run_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			routine.id,
			routine.title,
			routine.instruction,
			JSON.stringify(routine.timing),
			routine.missed,
			next === null ? "done" : "active",
			next,
			now,
		);
		const row = await tx.get<RoutineRow>(`${SELECT_ROUTINE} WHERE id = ?`, routine.id);
		if (row === undefined) throw new Error(`Routine ${routine.id} was not stored`);
		return toRoutine(row);
	});
}

export async function listRoutines(db: Db): Promise<Routine[]> {
	return (await db.all<RoutineRow>(`${SELECT_ROUTINE} ORDER BY created_at`)).map(toRoutine);
}

export async function resumeRoutine(db: Db, id: string, now: number): Promise<Routine | undefined> {
	const row = await db.get<RoutineRow>(`${SELECT_ROUTINE} WHERE id = ? AND status = 'paused'`, id);
	if (row === undefined) return undefined;
	const next = nextRun(toRoutine(row).timing, now) ?? null;
	await db.run(
		"UPDATE routines SET status = ?, next_run_at = ?, failures = 0 WHERE id = ? AND status = 'paused'",
		next === null ? "done" : "active",
		next,
		id,
	);
	const resumed = await db.get<RoutineRow>(`${SELECT_ROUTINE} WHERE id = ?`, id);
	return resumed === undefined ? undefined : toRoutine(resumed);
}

export async function deleteRoutine(db: Db, id: string): Promise<boolean> {
	return (await db.runCounted("DELETE FROM routines WHERE id = ?", id)) > 0;
}

export async function nextDueAt(db: Db): Promise<number | undefined> {
	const row = await db.get<{ at: number | null }>(
		"SELECT min(next_run_at) AS at FROM routines WHERE status = 'active'",
	);
	return row?.at ?? undefined;
}

export async function routineForConversation(
	db: Db,
	conversationId: ConversationId,
): Promise<{ title: string } | undefined> {
	return db.get<{ title: string }>("SELECT title FROM routines WHERE conversation_id = ?", conversationId);
}

const SELECT_CONVERSATION = "SELECT conversation_id AS conversationId FROM routines WHERE id = ?";

type ConversationRow = { conversationId: ConversationId | null };

export function conversationOf(db: Db, routineId: string): Promise<ConversationRow | undefined> {
	return db.get<ConversationRow>(SELECT_CONVERSATION, routineId);
}

export function keepFirstConversation(
	db: Db,
	routineId: string,
	created: ConversationId,
): Promise<ConversationId | undefined> {
	return db.transaction(async (tx) => {
		await tx.run(
			"UPDATE routines SET conversation_id = ? WHERE id = ? AND conversation_id IS NULL",
			created,
			routineId,
		);
		return (await tx.get<ConversationRow>(SELECT_CONVERSATION, routineId))?.conversationId ?? undefined;
	});
}

export function claimRunsToStart(db: Db, now: number): Promise<ClaimedRun[]> {
	return db.transaction(async (tx) => {
		const due = await tx.all<RoutineRow>(
			`${SELECT_ROUTINE} WHERE status = 'active' AND next_run_at <= ? ORDER BY next_run_at`,
			now,
		);
		for (const routine of due.map(toRoutine)) {
			const scheduledAt = scheduledAtToStart(routine, now);
			if (scheduledAt !== undefined) {
				await tx.run(
					"INSERT OR IGNORE INTO routine_runs (routine_id, scheduled_at, status) VALUES (?, ?, 'claimed')",
					routine.id,
					scheduledAt,
				);
			}
			const next = nextRun(routine.timing, now) ?? null;
			await tx.run(
				"UPDATE routines SET next_run_at = ?, status = ? WHERE id = ?",
				next,
				next === null ? "done" : "active",
				routine.id,
			);
		}
		return tx.all<ClaimedRun>(
			`SELECT r.routine_id AS routineId, r.scheduled_at AS scheduledAt, t.title, t.instruction
			 FROM routine_runs r JOIN routines t ON t.id = r.routine_id
			 WHERE r.status = 'claimed' ORDER BY r.scheduled_at`,
		);
	});
}

export async function markStarted(
	db: Db,
	run: { routineId: string; scheduledAt: number },
	now: number,
): Promise<void> {
	await db.run(
		"UPDATE routine_runs SET status = 'running', started_at = ? WHERE routine_id = ? AND scheduled_at = ? AND status = 'claimed'",
		now,
		run.routineId,
		run.scheduledAt,
	);
}

type RunKey = { routineId: string; scheduledAt: number };

async function settle(tx: SqliteExecutor, run: RunKey, succeeded: boolean, now: number): Promise<void> {
	const changed = await tx.runCounted(
		"UPDATE routine_runs SET status = ?, ended_at = ? WHERE routine_id = ? AND scheduled_at = ? AND status IN ('claimed', 'running')",
		succeeded ? "succeeded" : "failed",
		now,
		run.routineId,
		run.scheduledAt,
	);
	if (changed === 0) return;
	if (succeeded) {
		await tx.run("UPDATE routines SET failures = 0 WHERE id = ?", run.routineId);
		return;
	}
	await tx.run(
		"UPDATE routines SET failures = failures + 1, status = CASE WHEN failures + 1 >= ? AND status = 'active' THEN 'paused' ELSE status END WHERE id = ?",
		PAUSE_AFTER_FAILURES_IN_A_ROW,
		run.routineId,
	);
}

export function recordOutcome(db: Db, run: RunKey, succeeded: boolean, now: number): Promise<void> {
	return db.transaction((tx) => settle(tx, run, succeeded, now));
}

export function failStaleRuns(db: Db, now: number): Promise<void> {
	return db.transaction(async (tx) => {
		const stale = await tx.all<RunKey>(
			"SELECT routine_id AS routineId, scheduled_at AS scheduledAt FROM routine_runs WHERE status = 'running' AND started_at <= ?",
			now - STALE_RUN_MS,
		);
		for (const run of stale) await settle(tx, run, false, now);
	});
}

export function runRequestId(run: { routineId: string; scheduledAt: number }): string {
	return `routine:${run.routineId}:${run.scheduledAt}`;
}
