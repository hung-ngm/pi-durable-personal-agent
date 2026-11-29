import { arr, compile, int, obj, oneOf, opt, type Schema, type Static, str } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import {
	MAX_WORKSTREAMS,
	type Source,
	type WorkstreamContent,
	type WorkstreamRecord,
	type WorkstreamStatus,
} from "../../../shared/contracts";
import type { Db } from "../db";
import { type Parsed, parser, trimmed } from "./parse";

const PAGE_SIZE = 20;
const INDEX_SIZE = 8;

const STATUSES = ["active", "waiting", "completed", "cancelled"] as const;

const IdSchema = str({ minLength: 1, maxLength: 80, pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" });
const StatusSchema: Schema<WorkstreamStatus> = oneOf(STATUSES);
const RevisionSchema = int({ minimum: 0 });

const SourceSchema: Schema<Source> = obj({
	reference: str({ maxLength: 300 }),
	observation: str({ maxLength: 300 }),
	observedAt: str({ format: "date-time" }),
});

const ContentSchema: Schema<WorkstreamContent> = obj({
	title: str({ maxLength: 100 }),
	objective: str({ maxLength: 500 }),
	status: StatusSchema,
	notes: str({ maxLength: 3_000 }),
	nextStep: str({ maxLength: 300 }),
	sources: arr(SourceSchema, { maxItems: 8 }),
});

export const SaveWorkstreamSchema = obj({
	id: IdSchema,
	expectedRevision: RevisionSchema,
	content: ContentSchema,
});
export const ForgetWorkstreamSchema = obj({ id: IdSchema, expectedRevision: RevisionSchema });
export const ReadWorkstreamSchema = obj({ id: IdSchema });
export const FindWorkstreamsSchema = obj({
	query: opt(str({ maxLength: 200 })),
	status: opt(StatusSchema),
	offset: opt(int({ minimum: 0 })),
});

export type SaveWorkstreamInput = Static<typeof SaveWorkstreamSchema>;
export type ForgetWorkstreamInput = Static<typeof ForgetWorkstreamSchema>;

export type WorkstreamSummary = Pick<WorkstreamRecord, "id" | "revision"> &
	Pick<WorkstreamContent, "title" | "objective" | "status" | "nextStep">;

export const SAVE_CONFLICT =
	"Workstream changed or was forgotten. Read it again and reconcile your update; use a new ID for a forgotten workstream.";
export const MEMORY_FULL = `Workstream memory is full (${MAX_WORKSTREAMS} records). Ask which obsolete workstream to forget before adding another.`;
export const FORGET_CONFLICT = "Workstream changed. Read the current revision before forgetting it.";
export const FORGET_MISSING = "There is no workstream with that ID. Use workstreams_find to look it up.";

function cleanContent(content: WorkstreamContent, mask: (text: string) => string): Parsed<WorkstreamContent> {
	const title = trimmed(mask(content.title), "title", 100);
	if (!title.ok) return title;
	const objective = trimmed(mask(content.objective), "objective", 500);
	if (!objective.ok) return objective;
	const notes = trimmed(mask(content.notes), "notes", 3_000, 0);
	if (!notes.ok) return notes;
	const nextStep = trimmed(mask(content.nextStep), "nextStep", 300, 0);
	if (!nextStep.ok) return nextStep;
	const sources: Source[] = [];
	for (const source of content.sources) {
		const reference = trimmed(mask(source.reference), "reference", 300);
		if (!reference.ok) return reference;
		const observation = trimmed(mask(source.observation), "observation", 300);
		if (!observation.ok) return observation;
		if (mask(source.observedAt) !== source.observedAt)
			return { ok: false, error: "observedAt is not valid." };
		sources.push({
			reference: reference.value,
			observation: observation.value,
			observedAt: source.observedAt,
		});
	}
	return {
		ok: true,
		value: {
			title: title.value,
			objective: objective.value,
			status: content.status,
			notes: notes.value,
			nextStep: nextStep.value,
			sources,
		},
	};
}

export function refineWorkstreamSave(
	input: SaveWorkstreamInput,
	mask: (text: string) => string,
): Parsed<SaveWorkstreamInput> {
	if (mask(input.id) !== input.id) return { ok: false, error: "id is not valid." };
	const content = cleanContent(input.content, mask);
	return content.ok ? { ok: true, value: { ...input, content: content.value } } : content;
}

export const parseWorkstreamSave = parser(SaveWorkstreamSchema, (input) =>
	refineWorkstreamSave(input, (text) => text),
);

export const parseWorkstreamForget = parser(ForgetWorkstreamSchema, (input) => ({ ok: true, value: input }));

type Row = {
	id: string;
	revision: number;
	content: string | null;
	last_operation_id: string | null;
	updated_at: number;
};

const storedContent = compile(ContentSchema, { formats });

function toRecord(row: Row & { content: string }): WorkstreamRecord {
	const content: unknown = JSON.parse(row.content);
	if (!storedContent.check(content)) throw new Error(`Workstream ${row.id} has invalid stored content`);
	return {
		id: row.id,
		revision: row.revision,
		content,
		updatedAt: new Date(row.updated_at).toISOString(),
	};
}

function toSummary(row: Row & { content: string }): WorkstreamSummary {
	const { id, revision, content } = toRecord(row);
	return {
		id,
		revision,
		title: content.title,
		objective: content.objective,
		status: content.status,
		nextStep: content.nextStep,
	};
}

const SELECT_LIVE =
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
		`${SELECT_LIVE}
		AND (?2 IS NULL OR json_extract(content, '$.status') = ?2)
		AND (?3 = '' OR id ${match} OR ${fields} OR ${sources})
		ORDER BY updated_at DESC, id LIMIT ${PAGE_SIZE + 1} OFFSET ?4`,
		pattern,
		status ?? null,
		text,
		offset,
	);
	return {
		items: rows.slice(0, PAGE_SIZE).map(toSummary),
		nextOffset: rows.length > PAGE_SIZE ? offset + PAGE_SIZE : null,
	};
}

export async function recallWorkstreams(
	db: Pick<Db, "all">,
): Promise<{ items: WorkstreamSummary[]; hasMore: boolean }> {
	const rows = await db.all<Row & { content: string }>(
		`${SELECT_LIVE} AND json_extract(content, '$.status') IN ('active', 'waiting')
		ORDER BY json_extract(content, '$.status') = 'waiting', updated_at DESC, id LIMIT ${INDEX_SIZE + 1}`,
	);
	return { items: rows.slice(0, INDEX_SIZE).map(toSummary), hasMore: rows.length > INDEX_SIZE };
}

export async function listWorkstreams(db: Pick<Db, "all">): Promise<WorkstreamRecord[]> {
	const rows = await db.all<Row & { content: string }>(`${SELECT_LIVE} ORDER BY updated_at DESC, id`);
	return rows.map(toRecord);
}

export async function readWorkstream(db: Pick<Db, "get">, id: string): Promise<WorkstreamRecord | null> {
	const row = await db.get<Row & { content: string }>(`${SELECT_LIVE} AND id = ?`, id);
	return row === undefined ? null : toRecord(row);
}

export type SaveWorkstreamResult = { ok: true; record: WorkstreamRecord } | { ok: false; error: string };

export function saveWorkstream(
	db: Db,
	input: SaveWorkstreamInput,
	operationId: string,
	now: number,
): Promise<SaveWorkstreamResult> {
	return db.transaction(async (tx) => {
		const current = await tx.get<Row>(
			"SELECT id, revision, content, last_operation_id, updated_at FROM workstreams WHERE id = ?",
			input.id,
		);
		if (current !== undefined && current.last_operation_id === operationId) {
			return current.content === null
				? { ok: false, error: SAVE_CONFLICT }
				: { ok: true, record: toRecord({ ...current, content: current.content }) };
		}
		if ((current?.revision ?? 0) !== input.expectedRevision || current?.content === null)
			return { ok: false, error: SAVE_CONFLICT };
		if (current === undefined) {
			const live =
				(await tx.get<{ n: number }>("SELECT count(*) AS n FROM workstreams WHERE content IS NOT NULL"))?.n ??
				0;
			if (live >= MAX_WORKSTREAMS) return { ok: false, error: MEMORY_FULL };
		}
		const record: WorkstreamRecord = {
			id: input.id,
			revision: input.expectedRevision + 1,
			content: input.content,
			updatedAt: new Date(now).toISOString(),
		};
		await tx.run(
			`INSERT INTO workstreams (id, revision, content, last_operation_id, updated_at) VALUES (?, ?, ?, ?, ?)
			ON CONFLICT (id) DO UPDATE SET revision = excluded.revision, content = excluded.content,
				last_operation_id = excluded.last_operation_id, updated_at = excluded.updated_at`,
			record.id,
			record.revision,
			JSON.stringify(record.content),
			operationId,
			now,
		);
		return { ok: true, record };
	});
}

export type ForgetWorkstreamResult = { ok: true; forgotten: true } | { ok: false; error: string };

export function forgetWorkstream(
	db: Db,
	input: ForgetWorkstreamInput,
	operationId: string,
	now: number,
): Promise<ForgetWorkstreamResult> {
	return db.transaction(async (tx) => {
		const current = await tx.get<Pick<Row, "revision" | "content">>(
			"SELECT revision, content FROM workstreams WHERE id = ?",
			input.id,
		);
		if (current === undefined) return { ok: false, error: FORGET_MISSING };
		if (current.content === null) return { ok: true, forgotten: true };
		if (current.revision !== input.expectedRevision) return { ok: false, error: FORGET_CONFLICT };
		await tx.run(
			"UPDATE workstreams SET revision = ?, content = NULL, last_operation_id = ?, updated_at = ? WHERE id = ?",
			current.revision + 1,
			operationId,
			now,
			input.id,
		);
		return { ok: true, forgotten: true };
	});
}
