import type { SandboxSession } from "@pi-agent/contracts";
import type { Db } from "#agent/core/db";
import type { Session } from "#container/protocol";

export function listSessions(db: Db, limit: number): Promise<SandboxSession[]> {
	return db.all<SandboxSession>(
		"SELECT id, started_at AS startedAt, ended_at AS endedAt FROM sandbox_sessions ORDER BY started_at DESC, id DESC LIMIT ?",
		limit,
	);
}

export async function recordSession(db: Db, session: Session, now: number): Promise<void> {
	await db.transaction(async (tx) => {
		await tx.run(
			"INSERT INTO sandbox_sessions (id, started_at) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET ended_at = NULL",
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

export async function reconcileSessions(db: Db, live: Session | null, now: number): Promise<void> {
	if (live === null) await closeSessions(db, now);
	else await recordSession(db, live, now);
}
