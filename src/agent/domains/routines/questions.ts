import type { TaskId } from "@earendil-works/pi-durable";
import type { Db } from "#agent/core/db";

export const QUESTION_TTL_MS = 60 * 60_000;

export type OpenQuestion = { id: string; taskId: TaskId };

export async function openQuestion(
	db: Db,
	question: { id: string; taskId: TaskId; text: string; askedAt: number; expiresAt: number },
): Promise<void> {
	await db.run(
		"INSERT OR IGNORE INTO questions (id, task_id, text, status, asked_at, expires_at) VALUES (?, ?, ?, 'open', ?, ?)",
		question.id,
		question.taskId,
		question.text,
		question.askedAt,
		question.expiresAt,
	);
}

export async function closeQuestion(db: Db, id: string): Promise<void> {
	await db.run("UPDATE questions SET status = 'closed' WHERE id = ? AND status = 'open'", id);
}

export function questionAnsweredBy(
	db: Db,
	inboundId: string,
	now: number,
): Promise<(OpenQuestion & { replay: boolean }) | undefined> {
	return db.transaction(async (tx) => {
		const answered = await tx.get<OpenQuestion>(
			"SELECT id, task_id AS taskId FROM questions WHERE answered_by = ?",
			inboundId,
		);
		if (answered !== undefined) return { ...answered, replay: true };
		const open = await tx.get<OpenQuestion>(
			"SELECT id, task_id AS taskId FROM questions WHERE status = 'open' AND expires_at > ? ORDER BY asked_at LIMIT 1",
			now,
		);
		if (open === undefined) return undefined;
		await tx.run(
			"UPDATE questions SET status = 'answered', answered_by = ? WHERE id = ?",
			inboundId,
			open.id,
		);
		return { ...open, replay: false };
	});
}
