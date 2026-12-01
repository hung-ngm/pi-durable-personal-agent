import type { ConversationId } from "@earendil-works/pi-durable";
import type { BrowserCard, BrowserTaskSummary } from "@pi-agent/contracts";
import type { Db } from "#agent/core/db";

export type BrowserTaskStatus = "running" | "success" | "failure" | "error" | "cancelled";

export type BrowserTask = {
	id: string;
	conversationId: ConversationId;
	title: string;
	status: BrowserTaskStatus;
	message: string | null;
	images: string[];
	domains: string[];
	startedAt: number;
	completedAt: number | null;
};

type Row = Omit<BrowserTask, "images" | "domains"> & { images: string; domains: string };

const SELECT =
	"SELECT id, conversation_id AS conversationId, title, status, message, images, domains, started_at AS startedAt, completed_at AS completedAt FROM browser_tasks";

const words = (list: string) => (list === "" ? [] : list.split(" "));

const toTask = (row: Row): BrowserTask => ({
	...row,
	images: words(row.images),
	domains: words(row.domains),
});

export async function getTask(db: Db, id: string): Promise<BrowserTask | undefined> {
	const row = await db.get<Row>(`${SELECT} WHERE id = ?`, id);
	return row === undefined ? undefined : toTask(row);
}

export async function taskForConversation(
	db: Db,
	conversationId: ConversationId,
): Promise<BrowserTask | undefined> {
	const row = await db.get<Row>(`${SELECT} WHERE conversation_id = ?`, conversationId);
	return row === undefined ? undefined : toTask(row);
}

const OPEN_BROWSER =
	"EXISTS (SELECT 1 FROM browser_sessions WHERE browser_sessions.task_id = browser_tasks.id AND browser_sessions.status = 'open')";

export async function browserCards(db: Db): Promise<BrowserCard[]> {
	const rows = await db.all<{
		id: string;
		title: string;
		domains: string;
		startedAt: number;
		status: string;
		browser: number;
	}>(
		`SELECT id, title, domains, started_at AS startedAt, status, ${OPEN_BROWSER} AS browser FROM browser_tasks WHERE status = 'running' OR ${OPEN_BROWSER} ORDER BY started_at`,
	);
	return rows.map((row) => ({
		id: row.id,
		title: row.title,
		domains: words(row.domains),
		startedAt: row.startedAt,
		state: row.status === "running" ? "working" : "waiting",
		browser: row.browser === 1,
	}));
}

export async function listTasks(db: Db, limit: number): Promise<BrowserTask[]> {
	return (await db.all<Row>(`${SELECT} ORDER BY started_at DESC LIMIT ?`, limit)).map(toTask);
}

export async function listTaskSummaries(db: Db, limit: number): Promise<BrowserTaskSummary[]> {
	const tasks = await listTasks(db, limit);
	return tasks.map(({ id, title, status, domains, startedAt, completedAt, message }) => ({
		id,
		title,
		status,
		domains,
		startedAt,
		completedAt,
		message,
	}));
}

export async function startAssignment(
	db: Db,
	task: { id: string; conversationId: ConversationId; title: string },
	now: number,
): Promise<void> {
	await db.run(
		`INSERT INTO browser_tasks (id, conversation_id, title, status, started_at) VALUES (?, ?, ?, 'running', ?)
		 ON CONFLICT (id) DO UPDATE SET status = 'running', message = NULL, images = '', completed_at = NULL`,
		task.id,
		task.conversationId,
		task.title,
		now,
	);
}

export async function completeTask(
	db: Db,
	id: string,
	result: { status: Exclude<BrowserTaskStatus, "running">; message: string; images: string[] },
	now: number,
): Promise<boolean> {
	const changed = await db.runCounted(
		"UPDATE browser_tasks SET status = ?, message = ?, images = ?, completed_at = ? WHERE id = ? AND status = 'running'",
		result.status,
		result.message,
		result.images.join(" "),
		now,
		id,
	);
	return changed > 0;
}

export async function addDomain(db: Db, id: string, url: string | undefined): Promise<void> {
	if (url === undefined || !URL.canParse(url)) return;
	const { protocol, hostname } = new URL(url);
	if (!["http:", "https:"].includes(protocol) || hostname === "") return;
	await db.run(
		`UPDATE browser_tasks SET domains = trim(domains || ' ' || ?)
		WHERE id = ? AND instr(' ' || domains || ' ', ' ' || ? || ' ') = 0`,
		hostname,
		id,
		hostname,
	);
}
