import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import type { Db } from "#agent/core/db";

export const APPROVAL_TTL_MS = 30 * 60_000;

export type ApprovalStatus = "pending" | "approved" | "denied" | "expired" | "cancelled";

export type Decided = Exclude<ApprovalStatus, "pending" | "cancelled">;

export type Approval = {
	id: string;
	taskId: TaskId;
	hash: string;
	tool: string;
	arguments: string;
	status: ApprovalStatus;
	createdAt: number;
	expiresAt: number;
	decidedAt: number | null;
	notified: boolean;
	telegramChat: string | null;
	telegramMessage: number | null;
};

type Row = Omit<Approval, "notified"> & { notified: number };

const COLUMNS = `id, task_id AS taskId, hash, tool, arguments, status, created_at AS createdAt,
	expires_at AS expiresAt, decided_at AS decidedAt, notified, telegram_chat AS telegramChat,
	telegram_message AS telegramMessage`;

const approval = (row: Row | undefined): Approval | undefined =>
	row === undefined ? undefined : { ...row, notified: row.notified === 1 };

export async function openApproval(
	db: Db,
	opened: Pick<Approval, "id" | "taskId" | "hash" | "tool" | "arguments" | "createdAt" | "expiresAt">,
): Promise<Approval> {
	return db.transaction(async (tx) => {
		await tx.run(
			`INSERT INTO approvals (id, task_id, hash, tool, arguments, status, created_at, expires_at)
			VALUES (?, ?, ?, ?, ?, 'pending', ?, ?) ON CONFLICT DO NOTHING`,
			opened.id,
			opened.taskId,
			opened.hash,
			opened.tool,
			opened.arguments,
			opened.createdAt,
			opened.expiresAt,
		);
		const row = approval(
			await tx.get<Row>(
				`SELECT ${COLUMNS} FROM approvals WHERE task_id = ? AND hash = ?`,
				opened.taskId,
				opened.hash,
			),
		);
		if (row === undefined) throw new Error("Approval row vanished after insert");
		return row;
	});
}

export async function getApproval(db: Db, id: string): Promise<Approval | undefined> {
	return approval(await db.get<Row>(`SELECT ${COLUMNS} FROM approvals WHERE id = ?`, id));
}

export async function pendingApprovals(db: Db): Promise<Approval[]> {
	const rows = await db.all<Row>(
		`SELECT ${COLUMNS} FROM approvals WHERE status = 'pending' ORDER BY created_at`,
	);
	return rows.map((row) => ({ ...row, notified: row.notified === 1 }));
}

export async function markNotified(
	db: Db,
	id: string,
	telegram: { chat: string; message: number } | null,
): Promise<void> {
	await db.run(
		"UPDATE approvals SET notified = 1, telegram_chat = ?, telegram_message = ? WHERE id = ?",
		telegram?.chat ?? null,
		telegram?.message ?? null,
		id,
	);
}

export async function closeApproval(
	db: Db,
	id: string,
	hash: string,
	status: Exclude<ApprovalStatus, "pending">,
	now: number,
): Promise<Approval | undefined> {
	return approval(
		await db.get<Row>(
			`UPDATE approvals SET status = ?, decided_at = ? WHERE id = ? AND hash = ? AND status = 'pending'
			RETURNING ${COLUMNS}`,
			status,
			now,
			id,
			hash,
		),
	);
}

export async function cancelConversationApprovals(
	deps: { db: Db; now(): number },
	conversationOf: (taskId: TaskId) => Promise<ConversationId | undefined>,
	conversationId: ConversationId,
): Promise<Approval[]> {
	const closed: Approval[] = [];
	for (const pending of await pendingApprovals(deps.db)) {
		if ((await conversationOf(pending.taskId)) !== conversationId) continue;
		const approval = await closeApproval(deps.db, pending.id, pending.hash, "cancelled", deps.now());
		if (approval !== undefined) closed.push(approval);
	}
	return closed;
}
