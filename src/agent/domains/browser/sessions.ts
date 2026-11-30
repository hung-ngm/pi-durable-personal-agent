import type { Db } from "#agent/core/db";

export type BrowserSession = {
	id: string;
	taskId: string;
	writer: boolean;
	status: "open" | "closed";
	openedAt: number;
	vaultFilled: boolean;
};

type Row = Omit<BrowserSession, "writer" | "vaultFilled"> & { writer: number; vaultFilled: number };

const SELECT =
	"SELECT id, task_id AS taskId, writer, status, opened_at AS openedAt, vault_filled AS vaultFilled FROM browser_sessions";

const toSession = (row: Row): BrowserSession => ({
	...row,
	writer: row.writer === 1,
	vaultFilled: row.vaultFilled === 1,
});

export async function ownedSession(
	db: Db,
	taskId: string,
	sessionId: string,
): Promise<BrowserSession | undefined> {
	const row = await db.get<Row>(
		`${SELECT} WHERE id = ? AND task_id = ? AND status = 'open'`,
		sessionId,
		taskId,
	);
	return row === undefined ? undefined : toSession(row);
}

export async function openSessions(db: Db, taskId: string): Promise<BrowserSession[]> {
	return (
		await db.all<Row>(`${SELECT} WHERE task_id = ? AND status = 'open' ORDER BY opened_at DESC`, taskId)
	).map(toSession);
}

export async function openWriter(db: Db): Promise<BrowserSession | undefined> {
	const row = await db.get<Row>(`${SELECT} WHERE writer = 1 AND status = 'open'`);
	return row === undefined ? undefined : toSession(row);
}

export async function recordSession(
	db: Db,
	session: { id: string; taskId: string; writer: boolean },
	now: number,
): Promise<boolean> {
	const changed = await db.runCounted(
		"INSERT OR IGNORE INTO browser_sessions (id, task_id, writer, status, opened_at) VALUES (?, ?, ?, 'open', ?)",
		session.id,
		session.taskId,
		session.writer ? 1 : 0,
		now,
	);
	return changed > 0;
}

export async function closeSession(db: Db, sessionId: string, now: number): Promise<void> {
	await db.run(
		"UPDATE browser_sessions SET status = 'closed', closed_at = ? WHERE id = ? AND status = 'open'",
		now,
		sessionId,
	);
}

export async function markVaultFilled(db: Db, sessionId: string): Promise<void> {
	await db.run("UPDATE browser_sessions SET vault_filled = 1 WHERE id = ?", sessionId);
}
