import type { Session } from "../../../container/protocol";
import type { Db } from "../../core/db";

export async function recordSession(db: Db, session: Session, now: number): Promise<void> {
	await db.transaction(async (tx) => {
		await tx.run(
			"INSERT INTO sandbox_sessions (id, started_at) VALUES (?, ?) ON CONFLICT DO NOTHING",
			session.id,
			session.startedAt,
		);
		await tx.run(
			"DELETE FROM sandbox_ports WHERE session_id IN (SELECT id FROM sandbox_sessions WHERE ended_at IS NULL AND id <> ?)",
			session.id,
		);
		await tx.run(
			"UPDATE sandbox_sessions SET ended_at = ? WHERE ended_at IS NULL AND id <> ?",
			now,
			session.id,
		);
	});
}

export async function closeSessions(db: Db, now: number): Promise<void> {
	await db.transaction(async (tx) => {
		await tx.run(
			"DELETE FROM sandbox_ports WHERE session_id IN (SELECT id FROM sandbox_sessions WHERE ended_at IS NULL)",
		);
		await tx.run("UPDATE sandbox_sessions SET ended_at = ? WHERE ended_at IS NULL", now);
	});
}
