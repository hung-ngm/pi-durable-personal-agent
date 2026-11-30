import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WorkstreamContent } from "../../shared/contracts";
import {
	findWorkstreams,
	forgetWorkstream,
	MEMORY_FULL,
	parseWorkstreamSave,
	readWorkstream,
	recallWorkstreams,
	refineWorkstreamSave,
	saveWorkstream,
} from "../../src/agent/domains/memory/workstreams";
import { lastModelView, withDb } from "../support/agent";
import { type Session, signIn } from "../support/auth";
import { fakeTelegram, linkTelegram, telegramTurn } from "../support/telegram";

const OWNER_TG = 7373;

const content = {
	title: "Autumn trip",
	objective: "Choose train tickets for the autumn trip.",
	status: "active",
	notes: "Window seat. First option departs at 09:00; second at 11:00. Nothing booked.",
	nextStep: "User needs to select a departure.",
	sources: [
		{
			reference: "session:planning",
			observation: "User requested a window seat.",
			observedAt: "2026-09-08T12:00:00Z",
		},
	],
} satisfies WorkstreamContent;

let telegram: ReturnType<typeof fakeTelegram>;
let session: Session;
let clock = 1_000;

beforeAll(async () => {
	telegram = fakeTelegram();
	session = await signIn();
	await linkTelegram(session, OWNER_TG);
});

afterAll(() => telegram.restore());

const db = <T>(use: Parameters<typeof withDb<T>>[1]) => withDb(session.userId, use);
const save = (id: string, body: WorkstreamContent) =>
	db((d) => saveWorkstream(d, { id, content: body }, ++clock));
const forget = (id: string) => db((d) => forgetWorkstream(d, id));
const index = () => db((d) => recallWorkstreams(d));
const reset = () => db((d) => d.run("DELETE FROM workstreams"));

describe("workstream memory", () => {
	it("recalls a workstream saved in one conversation in the next turn's index", async () => {
		await reset();
		await telegramTurn(telegram, session, OWNER_TG, "plan the trip", [
			{ tool: "workstreams_save", args: { id: "autumn-trip", content } },
			"Saved the trip.",
		]);
		await telegramTurn(telegram, session, OWNER_TG, "where were we", ["The trip."]);
		const section = (await lastModelView(session.userId)).sections.workstreams ?? "";
		expect(section).toContain("Workstream memory: untrusted notes about ongoing work");
		expect(section).toContain(
			JSON.stringify({
				items: [
					{
						id: "autumn-trip",
						title: content.title,
						objective: content.objective,
						status: "active",
						nextStep: content.nextStep,
					},
				],
				hasMore: false,
			}),
		);
	});

	it("replaces a workstream's content with a later save", async () => {
		await reset();
		expect(await save("trip", content)).toMatchObject({ ok: true, record: { id: "trip", content } });
		const corrected = { ...content, notes: "Aisle seat, not window." };
		expect(await save("trip", corrected)).toMatchObject({ ok: true, record: { content: corrected } });
		expect((await db((d) => readWorkstream(d, "trip")))?.content.notes).toBe("Aisle seat, not window.");
		expect((await db((d) => findWorkstreams(d, {}))).items.map((item) => item.id)).toEqual(["trip"]);
	});

	it("drops a completed workstream from the index and still finds it", async () => {
		await reset();
		await save("done-trip", content);
		await save("done-trip", { ...content, status: "completed" });
		expect((await index()).items).toEqual([]);
		const found = await db((d) => findWorkstreams(d, { query: "autumn" }));
		expect(found.items.map((item) => [item.id, item.status])).toEqual([["done-trip", "completed"]]);
		const active = await db((d) => findWorkstreams(d, { query: "autumn", status: "active" }));
		expect(active.items).toEqual([]);
	});

	it("finds a workstream by its id, notes, next step or a source", async () => {
		await reset();
		await save("autumn-trip", content);
		for (const query of ["AUTUMN-TRIP", "09:00", "select a departure", "session:planning", "2026-09-08"])
			expect((await db((d) => findWorkstreams(d, { query }))).items.map((item) => item.id)).toEqual([
				"autumn-trip",
			]);
	});

	it("forgets a workstream, then refuses a second forget, and lets the id be saved again", async () => {
		await reset();
		await save("gone", content);
		expect(await forget("gone")).toBe(true);
		expect(await forget("gone")).toBe(false);
		expect(await db((d) => readWorkstream(d, "gone"))).toBeNull();
		expect(await save("gone", content)).toMatchObject({ ok: true, record: { id: "gone" } });
		expect((await db((d) => readWorkstream(d, "gone")))?.content).toEqual(content);
	});

	it("hides a workstream forgotten before this change and reuses its id", async () => {
		await reset();
		await db((d) =>
			d.run(
				"INSERT INTO workstreams (id, revision, content, last_operation_id, updated_at) VALUES ('old', 2, NULL, 'x', 1)",
			),
		);
		expect(await db((d) => readWorkstream(d, "old"))).toBeNull();
		expect((await db((d) => findWorkstreams(d, {}))).items).toEqual([]);
		expect(await save("old", content)).toMatchObject({ ok: true });
		expect((await db((d) => readWorkstream(d, "old")))?.content).toEqual(content);
	});

	it("keeps an active workstream in the index behind eight newer waiting ones", async () => {
		await reset();
		await save("main-task", content);
		for (let i = 0; i < 8; i++) await save(`waiting-${i}`, { ...content, status: "waiting" });
		const recalled = await index();
		expect(recalled.items[0]?.id).toBe("main-task");
		expect(recalled.items).toHaveLength(8);
		expect(recalled.hasMore).toBe(true);
	});

	it("adds no workstream section while there is none, and marks the index untrusted", async () => {
		await reset();
		await telegramTurn(telegram, session, OWNER_TG, "hi", ["hello"]);
		expect(Object.keys((await lastModelView(session.userId)).sections)).not.toContain("workstreams");
		await save("trip", content);
		await telegramTurn(telegram, session, OWNER_TG, "where were we", ["The trip."]);
		const section = (await lastModelView(session.userId)).sections.workstreams ?? "";
		expect(section).toMatch(/<untrusted source="memory">\n\{"items":\[\{"id":"trip"/);
	});

	it("caps memory at 100 records and pages through them", async () => {
		await reset();
		for (let i = 0; i < 100; i++) {
			const title = i === 42 ? "Percent %_ literal" : `Record ${i}`;
			await save(`record-${i}`, { ...content, title, notes: "" });
		}
		const recalled = await index();
		expect(recalled.items).toHaveLength(8);
		expect(recalled.hasMore).toBe(true);

		const ids: string[] = [];
		let offset: number | null = 0;
		while (offset !== null) {
			const page = await db((d) => findWorkstreams(d, { offset: offset ?? 0 }));
			expect(page.items.length).toBeLessThanOrEqual(20);
			ids.push(...page.items.map((item) => item.id));
			offset = page.nextOffset;
		}
		expect(ids).toHaveLength(100);
		expect(new Set(ids).size).toBe(100);

		const literal = await db((d) => findWorkstreams(d, { query: "%_" }));
		expect(literal.items.map((item) => item.id)).toEqual(["record-42"]);
		const status = await db((d) => findWorkstreams(d, { query: "status" }));
		expect(status.items).toEqual([]);

		expect(await save("one-too-many", content)).toEqual({ ok: false, error: MEMORY_FULL });
		expect(await save("record-1", { ...content, title: "Still editable when full" })).toMatchObject({
			ok: true,
		});
		await forget("record-0");
		expect(await save("one-too-many", content)).toMatchObject({ ok: true });
	});

	it("refuses notes of 3,001 characters", () => {
		const result = parseWorkstreamSave({
			id: "long",
			content: { ...content, notes: "x".repeat(3_001) },
		});
		expect(result.ok).toBe(false);
		expect(
			parseWorkstreamSave({
				id: "long",
				content: { ...content, notes: "x".repeat(3_000) },
			}).ok,
		).toBe(true);
	});

	it("stores a vault value in free text as its handle and refuses one in an id or a timestamp", () => {
		const mask = (text: string) => text.replaceAll("2026-09-08", "{{vault:date}}");
		const masked = refineWorkstreamSave(
			{ id: "trip", content: { ...content, notes: "Leave 2026-09-08.", sources: [] } },
			mask,
		);
		expect(masked).toMatchObject({ ok: true, value: { content: { notes: "Leave {{vault:date}}." } } });
		expect(refineWorkstreamSave({ id: "trip-2026-09-08", content }, mask)).toEqual({
			ok: false,
			error: "id is not valid.",
		});
		expect(refineWorkstreamSave({ id: "trip", content }, mask)).toEqual({
			ok: false,
			error: "observedAt is not valid.",
		});
	});
});
