import { arr, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { Db } from "../db";
import { type Parsed, parser, trimmed } from "./parse";

export const MAX_WORKSTREAMS = 100;
const PAGE = 20;
const INDEX = 8;

const STATUSES = ["active", "waiting", "completed", "cancelled"] as const;
export type WorkstreamStatus = (typeof STATUSES)[number];

export type Source = { reference: string; observation: string; observedAt: string };
export type WorkstreamContent = {
	title: string;
	objective: string;
	status: WorkstreamStatus;
	notes: string;
	nextStep: string;
	sources: Source[];
};
export type WorkstreamRecord = {
	id: string;
	revision: number;
	content: WorkstreamContent;
	updatedAt: string;
};
export type WorkstreamSummary = Pick<WorkstreamRecord, "id" | "revision"> &
	Pick<WorkstreamContent, "title" | "objective" | "status" | "nextStep">;

export const CHANGED_OR_FORGOTTEN =
	"Workstream changed or was forgotten. Read it again and reconcile your update; use a new ID for a forgotten workstream.";
export const FULL =
	"Workstream memory is full (100 records). Ask which obsolete workstream to forget before adding another.";
export const CHANGED = "Workstream changed. Read the current revision before forgetting it.";

const Id = str({ minLength: 1, maxLength: 80, pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" });
const Status = oneOf(STATUSES);
const Revision = int({ minimum: 0 });

const ContentSchema = obj({
	title: str({ maxLength: 100 }),
	objective: str({ maxLength: 500 }),
	status: Status,
	notes: str({ maxLength: 3_000 }),
	nextStep: str({ maxLength: 300 }),
	sources: arr(
		obj({
			reference: str({ maxLength: 300 }),
			observation: str({ maxLength: 300 }),
			observedAt: str({ format: "date-time" }),
		}),
		{ maxItems: 8 },
	),
});

export const SaveSchema = obj({ id: Id, expectedRevision: Revision, content: ContentSchema });
export const ForgetSchema = obj({ id: Id, expectedRevision: Revision });
export const ReadSchema = obj({ id: Id });
export const FindSchema = obj({
	query: opt(str({ maxLength: 200 })),
	status: opt(Status),
	offset: opt(int({ minimum: 0 })),
});

export type SaveInput = { id: string; expectedRevision: number; content: WorkstreamContent };
export type ForgetInput = { id: string; expectedRevision: number };

function cleanContent(content: WorkstreamContent): Parsed<WorkstreamContent> {
	const fields = [
		["title", trimmed(content.title, "title", 100)],
		["objective", trimmed(content.objective, "objective", 500)],
		["notes", trimmed(content.notes, "notes", 3_000, 0)],
		["nextStep", trimmed(content.nextStep, "nextStep", 300, 0)],
	] as const;
	const out: Partial<WorkstreamContent> = { status: content.status };
	for (const [name, result] of fields) {
		if (!result.ok) return result;
		out[name] = result.value;
	}
	const sources: Source[] = [];
	for (const source of content.sources) {
		const reference = trimmed(source.reference, "reference", 300);
		if (!reference.ok) return reference;
		const observation = trimmed(source.observation, "observation", 300);
		if (!observation.ok) return observation;
		sources.push({
			reference: reference.value,
			observation: observation.value,
			observedAt: source.observedAt,
		});
	}
	return { ok: true, value: { ...(out as WorkstreamContent), sources } };
}

export const parseSave = parser(SaveSchema, (input) => {
	const content = cleanContent(input.content as WorkstreamContent);
	return content.ok ? { ok: true, value: { ...input, content: content.value } } : content;
});

export const parseForget = parser(ForgetSchema, (input) => ({ ok: true, value: input }));

type Row = {
	id: string;
	revision: number;
	content: string | null;
	last_operation_id: string | null;
	updated_at: number;
};

const record = (row: Row & { content: string }): WorkstreamRecord => ({
	id: row.id,
	revision: row.revision,
	content: JSON.parse(row.content) as WorkstreamContent,
	updatedAt: new Date(row.updated_at).toISOString(),
});

function summary(row: Row & { content: string }): WorkstreamSummary {
	const { id, revision, content } = record(row);
	return {
		id,
		revision,
		title: content.title,
		objective: content.objective,
		status: content.status,
		nextStep: content.nextStep,
	};
}

const LIVE =
	"SELECT id, revision, content, last_operation_id, updated_at FROM workstreams WHERE content IS NOT NULL";

export async function findWorkstreams(
	db: Pick<Db, "all">,
	{
		query = "",
		status,
		offset = 0,
	}: { query?: string | undefined; status?: WorkstreamStatus | undefined; offset?: number | undefined },
): Promise<{ items: WorkstreamSummary[]; nextOffset: number | null }> {
	const text = query.trim();
	const pattern = `%${text.replace(/[\\%_]/g, "\\$&")}%`;
	const match = String.raw`LIKE ?1 ESCAPE '\'`;
	const fields = ["title", "objective", "status", "notes", "nextStep"]
		.map((field) => `json_extract(content, '$.${field}') ${match}`)
		.join(" OR ");
	const sources = `EXISTS (SELECT 1 FROM json_each(content, '$.sources') AS s WHERE ${[
		"reference",
		"observation",
		"observedAt",
	]
		.map((field) => `json_extract(s.value, '$.${field}') ${match}`)
		.join(" OR ")})`;
	const rows = await db.all<Row & { content: string }>(
		`${LIVE}
		AND (?2 IS NULL OR json_extract(content, '$.status') = ?2)
		AND (?3 = '' OR id ${match} OR ${fields} OR ${sources})
		ORDER BY updated_at DESC, id LIMIT ${PAGE + 1} OFFSET ?4`,
		pattern,
		status ?? null,
		text,
		offset,
	);
	return { items: rows.slice(0, PAGE).map(summary), nextOffset: rows.length > PAGE ? offset + PAGE : null };
}

export async function recallWorkstreams(
	db: Pick<Db, "all">,
): Promise<{ items: WorkstreamSummary[]; hasMore: boolean }> {
	const rows = await db.all<Row & { content: string }>(
		`${LIVE} AND json_extract(content, '$.status') IN ('active', 'waiting') ORDER BY updated_at DESC, id LIMIT ${INDEX + 1}`,
	);
	return { items: rows.slice(0, INDEX).map(summary), hasMore: rows.length > INDEX };
}

export async function listWorkstreams(db: Pick<Db, "all">): Promise<WorkstreamRecord[]> {
	const rows = await db.all<Row & { content: string }>(`${LIVE} ORDER BY updated_at DESC, id`);
	return rows.map(record);
}

export async function readWorkstream(db: Pick<Db, "get">, id: string): Promise<WorkstreamRecord | null> {
	const row = await db.get<Row & { content: string }>(`${LIVE} AND id = ?`, id);
	return row === undefined ? null : record(row);
}

export type SaveResult = { ok: true; record: WorkstreamRecord } | { ok: false; error: string };

export function saveWorkstream(
	db: Db,
	input: SaveInput,
	operationId: string,
	now: number,
): Promise<SaveResult> {
	return db.transaction(async (tx) => {
		const current = await tx.get<Row>(
			"SELECT id, revision, content, last_operation_id, updated_at FROM workstreams WHERE id = ?",
			input.id,
		);
		if (current !== undefined && current.last_operation_id === operationId) {
			return current.content === null
				? { ok: false, error: CHANGED_OR_FORGOTTEN }
				: { ok: true, record: record({ ...current, content: current.content }) };
		}
		if ((current?.revision ?? 0) !== input.expectedRevision || current?.content === null)
			return { ok: false, error: CHANGED_OR_FORGOTTEN };
		if (current === undefined) {
			const live =
				(await tx.get<{ n: number }>("SELECT count(*) AS n FROM workstreams WHERE content IS NOT NULL"))?.n ??
				0;
			if (live >= MAX_WORKSTREAMS) return { ok: false, error: FULL };
		}
		const saved: Row & { content: string } = {
			id: input.id,
			revision: input.expectedRevision + 1,
			content: JSON.stringify(input.content),
			last_operation_id: operationId,
			updated_at: now,
		};
		await tx.run(
			`INSERT INTO workstreams (id, revision, content, last_operation_id, updated_at) VALUES (?, ?, ?, ?, ?)
			ON CONFLICT (id) DO UPDATE SET revision = excluded.revision, content = excluded.content,
				last_operation_id = excluded.last_operation_id, updated_at = excluded.updated_at`,
			saved.id,
			saved.revision,
			saved.content,
			saved.last_operation_id,
			saved.updated_at,
		);
		return { ok: true, record: record(saved) };
	});
}

export type ForgetResult = { ok: true; forgotten: true } | { ok: false; error: string };

export function forgetWorkstream(
	db: Db,
	input: ForgetInput,
	operationId: string,
	now: number,
): Promise<ForgetResult> {
	return db.transaction(async (tx) => {
		const current = await tx.get<Row>("SELECT revision, content FROM workstreams WHERE id = ?", input.id);
		if (current?.content === null) return { ok: true, forgotten: true };
		if (current !== undefined && current.revision !== input.expectedRevision)
			return { ok: false, error: CHANGED };
		await tx.run(
			`INSERT INTO workstreams (id, revision, content, last_operation_id, updated_at) VALUES (?, ?, NULL, ?, ?)
			ON CONFLICT (id) DO UPDATE SET revision = excluded.revision, content = NULL,
				last_operation_id = excluded.last_operation_id, updated_at = excluded.updated_at`,
			input.id,
			(current?.revision ?? 0) + 1,
			operationId,
			now,
		);
		return { ok: true, forgotten: true };
	});
}
