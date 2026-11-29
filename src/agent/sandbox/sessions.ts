import type { Session } from "../../sandbox/user-sandbox";
import type { Db } from "../db";

export async function recordSession(db: Db, session: Session, now: number): Promise<void> {
	await db.transaction(async (tx) => {
		await tx.run(
			"INSERT INTO sandbox_sessions (id, started_at) VALUES (?, ?) ON CONFLICT DO NOTHING",
			session.id,
			session.startedAt,
		);
		await tx.run(
			"UPDATE sandbox_sessions SET ended_at = ? WHERE ended_at IS NULL AND id <> ?",
			now,
			session.id,
		);
	});
}

export async function closeSessions(db: Db, now: number): Promise<void> {
	await db.run("UPDATE sandbox_sessions SET ended_at = ? WHERE ended_at IS NULL", now);
}
