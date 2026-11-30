import { arr, compile, int, obj, oneOf, opt, type Schema, type Static, str } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import {
	MAX_WORKSTREAMS,
	type Source,
	type WorkstreamContent,
	type WorkstreamRecord,
	type WorkstreamStatus,
} from "../../../../shared/contracts";
import { type Parsed, parser, trimmed } from "../../../lib/parse";
import type { Db } from "../../core/db";

const PAGE_SIZE = 20;
const INDEX_SIZE = 8;

const STATUSES = ["active", "waiting", "completed", "cancelled"] as const;

const IdSchema = str({ minLength: 1, maxLength: 80, pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" });
const StatusSchema: Schema<WorkstreamStatus> = oneOf(STATUSES);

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

export const SaveWorkstreamSchema = obj({ id: IdSchema, content: ContentSchema });
export const WorkstreamIdSchema = obj({ id: IdSchema });
export const FindWorkstreamsSchema = obj({
	query: opt(str({ maxLength: 200 })),
	status: opt(StatusSchema),
	offset: opt(int({ minimum: 0 })),
});

export type SaveWorkstreamInput = Static<typeof SaveWorkstreamSchema>;

export type WorkstreamSummary = Pick<WorkstreamRecord, "id"> &
	Pick<WorkstreamContent, "title" | "objective" | "status" | "nextStep">;

export const MEMORY_FULL = `Workstream memory is full (${MAX_WORKSTREAMS} records). Ask which obsolete workstream to forget before adding another.`;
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

type Row = { id: string; content: string; updated_at: number };

const storedContent = compile(ContentSchema, { formats });

function toRecord(row: Row): WorkstreamRecord {
	const content: unknown = JSON.parse(row.content);
	if (!storedContent.check(content)) throw new Error(`Workstream ${row.id} has invalid stored content`);
	return { id: row.id, content, updatedAt: new Date(row.updated_at).toISOString() };
}

function toSummary({ id, content }: WorkstreamRecord): WorkstreamSummary {
	return {
		id,
		title: content.title,
		objective: content.objective,
		status: content.status,
		nextStep: content.nextStep,
	};
}

function mentions({ id, content }: WorkstreamRecord, text: string): boolean {
	return [
		id,
		content.title,
		content.objective,
		content.status,
		content.notes,
		content.nextStep,
		...content.sources.flatMap((source) => [source.reference, source.observation, source.observedAt]),
	].some((field) => field.toLowerCase().includes(text));
}

const SELECT_LIVE = "SELECT id, content, updated_at FROM workstreams WHERE content IS NOT NULL";

export async function listWorkstreams(db: Pick<Db, "all">): Promise<WorkstreamRecord[]> {
	const rows = await db.all<Row>(`${SELECT_LIVE} ORDER BY updated_at DESC, id`);
	return rows.map(toRecord);
}

export async function findWorkstreams(
	db: Pick<Db, "all">,
	{
		query = "",
		status,
		offset = 0,
	}: { query?: string | undefined; status?: WorkstreamStatus | undefined; offset?: number | undefined },
): Promise<{ items: WorkstreamSummary[]; nextOffset: number | null }> {
	const text = query.trim().toLowerCase();
	const matches = (await listWorkstreams(db)).filter(
		(record) => (status === undefined || record.content.status === status) && mentions(record, text),
	);
	const end = offset + PAGE_SIZE;
	return { items: matches.slice(offset, end).map(toSummary), nextOffset: end < matches.length ? end : null };
}

export async function recallWorkstreams(
	db: Pick<Db, "all">,
): Promise<{ items: WorkstreamSummary[]; hasMore: boolean }> {
	const records = await listWorkstreams(db);
	const open = [
		...records.filter((record) => record.content.status === "active"),
		...records.filter((record) => record.content.status === "waiting"),
	];
	return { items: open.slice(0, INDEX_SIZE).map(toSummary), hasMore: open.length > INDEX_SIZE };
}

export async function readWorkstream(db: Pick<Db, "get">, id: string): Promise<WorkstreamRecord | null> {
	const row = await db.get<Row>(`${SELECT_LIVE} AND id = ?`, id);
	return row === undefined ? null : toRecord(row);
}

export type SaveWorkstreamResult = { ok: true; record: WorkstreamRecord } | { ok: false; error: string };

export function saveWorkstream(
	db: Db,
	input: SaveWorkstreamInput,
	now: number,
): Promise<SaveWorkstreamResult> {
	return db.transaction(async (tx) => {
		const live = await tx.all<Pick<Row, "id">>("SELECT id FROM workstreams WHERE content IS NOT NULL");
		if (live.length >= MAX_WORKSTREAMS && !live.some((row) => row.id === input.id))
			return { ok: false, error: MEMORY_FULL };
		await tx.run(
			`INSERT INTO workstreams (id, revision, content, last_operation_id, updated_at) VALUES (?, 1, ?, NULL, ?)
			ON CONFLICT (id) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at`,
			input.id,
			JSON.stringify(input.content),
			now,
		);
		return {
			ok: true,
			record: { id: input.id, content: input.content, updatedAt: new Date(now).toISOString() },
		};
	});
}

export async function forgetWorkstream(db: Db, id: string): Promise<boolean> {
	return (await db.runCounted("DELETE FROM workstreams WHERE id = ?", id)) > 0;
}
