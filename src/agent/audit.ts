import type { Db } from "./db";

export type AuditStatus = "started" | "succeeded" | "failed" | "blocked" | "outcome_unknown";

export type Settled = Exclude<AuditStatus, "started">;

export type AuditRow = {
	key: string;
	action: string;
	detail: string;
	approvalId: string | null;
	status: AuditStatus;
	outcome: string | null;
	startedAt: number;
	endedAt: number | null;
};

export type AuditStart = Pick<AuditRow, "key" | "action" | "detail" | "startedAt"> & {
	approvalId?: string;
};

export async function startAudit(db: Db, entry: AuditStart): Promise<"new" | AuditStatus> {
	const inserted = await db.runCounted(
		`INSERT INTO audit (key, action, detail, approval_id, status, started_at)
		VALUES (?, ?, ?, ?, 'started', ?) ON CONFLICT DO NOTHING`,
		entry.key,
		entry.action,
		entry.detail,
		entry.approvalId ?? null,
		entry.startedAt,
	);
	if (inserted === 1) return "new";
	const row = await db.get<{ status: AuditStatus }>("SELECT status FROM audit WHERE key = ?", entry.key);
	return row?.status ?? "started";
}

export async function settleAudit(
	db: Db,
	key: string,
	status: Settled,
	outcome: string | null,
	now: number,
): Promise<void> {
	await db.run(
		"UPDATE audit SET status = ?, outcome = ?, ended_at = ? WHERE key = ? AND status = 'started'",
		status,
		outcome,
		now,
		key,
	);
}

export async function recordBlocked(db: Db, entry: AuditStart, outcome: string): Promise<void> {
	await db.run(
		`INSERT INTO audit (key, action, detail, approval_id, status, outcome, started_at, ended_at)
		VALUES (?, ?, ?, ?, 'blocked', ?, ?, ?)
		ON CONFLICT (key) DO UPDATE SET status = 'blocked', outcome = excluded.outcome, ended_at = excluded.ended_at
		WHERE audit.status = 'started'`,
		entry.key,
		entry.action,
		entry.detail,
		entry.approvalId ?? null,
		outcome,
		entry.startedAt,
		entry.startedAt,
	);
}

export async function auditRows(db: Db, limit = 100): Promise<AuditRow[]> {
	return db.all<AuditRow>(
		`SELECT key, action, detail, approval_id AS approvalId, status, outcome, started_at AS startedAt,
		ended_at AS endedAt FROM audit ORDER BY started_at DESC, key LIMIT ?`,
		limit,
	);
}
