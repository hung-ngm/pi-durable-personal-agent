import { fromBase64Url, toBase64Url } from "#lib/encoding";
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
	return db.transaction(async (tx) => {
		const inserted = await tx.runCounted(
			`INSERT INTO audit (key, action, detail, approval_id, status, started_at)
			VALUES (?, ?, ?, ?, 'started', ?) ON CONFLICT DO NOTHING`,
			entry.key,
			entry.action,
			entry.detail,
			entry.approvalId ?? null,
			entry.startedAt,
		);
		if (inserted === 1) return "new";
		const row = await tx.get<{ status: AuditStatus }>("SELECT status FROM audit WHERE key = ?", entry.key);
		return row?.status ?? "started";
	});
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

export const TOOL_AUDIT_PREFIX = "tool:";

export type EffectIntent = Pick<AuditRow, "key" | "action" | "detail"> & { approvalId?: string };

export type EffectOutcome = { status: Exclude<Settled, "blocked">; outcome: string | null };

export type Effect<T> = { ran: true; value: T } | { ran: false; status: AuditStatus };

export type Effects = {
	run<T>(
		intent: EffectIntent,
		perform: () => Promise<T>,
		settle: (value: T) => EffectOutcome,
	): Promise<Effect<T>>;
};

const INTERRUPTED = "the Durable Object restarted during this action";

export function effects(db: Db, now: () => number, mask: (text: string) => string): Effects {
	const active = new Set<string>();
	return {
		async run(intent, perform, settle) {
			const key = intent.key;
			if (active.has(key)) return { ran: false, status: "started" };
			active.add(key);
			try {
				const started = await startAudit(db, { ...intent, detail: mask(intent.detail), startedAt: now() });
				if (started === "started") {
					await settleAudit(db, key, "outcome_unknown", INTERRUPTED, now());
					return { ran: false, status: "outcome_unknown" };
				}
				if (started !== "new") return { ran: false, status: started };
				try {
					const value = await perform();
					const { status, outcome } = settle(value);
					await settleAudit(db, key, status, outcome === null ? null : mask(outcome), now());
					return { ran: true, value };
				} catch (error) {
					await settleAudit(db, key, "failed", mask(String(error)), now());
					throw error;
				}
			} finally {
				active.delete(key);
			}
		},
	};
}

export async function settleInterruptedEffects(db: Db, now: number): Promise<void> {
	await db.run(
		"UPDATE audit SET status = 'outcome_unknown', outcome = ?, ended_at = ? WHERE status = 'started' AND key NOT LIKE ?",
		INTERRUPTED,
		now,
		`${TOOL_AUDIT_PREFIX}%`,
	);
}

export async function telegramSendStatuses(db: Db, approvalId: string): Promise<AuditStatus[]> {
	const rows = await db.all<{ status: AuditStatus }>(
		"SELECT status FROM audit WHERE approval_id = ? AND action = 'telegram_send'",
		approvalId,
	);
	return rows.map((row) => row.status);
}

export type AuditCursor = { startedAt: number; key: string };

const AUDIT_COLUMNS = [
	"key",
	"action",
	"substr(detail, 1, 2000) AS detail",
	"approval_id AS approvalId",
	"status",
	"outcome",
	"started_at AS startedAt",
	"ended_at AS endedAt",
].join(", ");

export function auditCursor(cursor: AuditCursor): string {
	return toBase64Url(
		new TextEncoder().encode(JSON.stringify({ startedAt: cursor.startedAt, key: cursor.key })),
	);
}

export function parseAuditCursor(text: string): AuditCursor | undefined {
	try {
		const parsed: unknown = JSON.parse(new TextDecoder().decode(fromBase64Url(text)));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
		if (
			Object.keys(parsed).length !== 2 ||
			!Object.hasOwn(parsed, "startedAt") ||
			!Object.hasOwn(parsed, "key")
		)
			return undefined;
		let startedAt: unknown;
		let key: unknown;
		for (const [name, field] of Object.entries(parsed)) {
			if (name === "startedAt") startedAt = field;
			else key = field;
		}
		if (typeof startedAt !== "number" || !Number.isSafeInteger(startedAt)) return undefined;
		if (typeof key !== "string" || key.length === 0) return undefined;
		return { startedAt, key };
	} catch {
		return undefined;
	}
}

export async function auditPage(
	db: Db,
	before: AuditCursor | undefined,
	limit: number,
): Promise<{ rows: AuditRow[]; more: boolean }> {
	const where = before === undefined ? "" : " WHERE (started_at, key) < (?, ?)";
	const sql = `SELECT ${AUDIT_COLUMNS} FROM audit${where} ORDER BY started_at DESC, key DESC LIMIT ?`;
	const rows =
		before === undefined
			? await db.all<AuditRow>(sql, limit + 1)
			: await db.all<AuditRow>(sql, before.startedAt, before.key, limit + 1);
	const more = rows.length > limit;
	return { rows: more ? rows.slice(0, limit) : rows, more };
}
