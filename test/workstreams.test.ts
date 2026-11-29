import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WorkstreamContent } from "../shared/contracts";
import {
	FORGET_CONFLICT,
	FORGET_MISSING,
	findWorkstreams,
	forgetWorkstream,
	MEMORY_FULL,
	parseWorkstreamSave,
	readWorkstream,
	recallWorkstreams,
	refineWorkstreamSave,
	SAVE_CONFLICT,
	saveWorkstream,
} from "../src/agent/memory/workstreams";
import {
	fakeTelegram,
	lastModelView,
	linkTelegram,
	type Session,
	signIn,
	telegramTurn,
	withDb,
} from "./helpers";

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
const save = (id: string, expectedRevision: number, body: WorkstreamContent, operation: string) =>
	db((d) => saveWorkstream(d, { id, expectedRevision, content: body }, operation, ++clock));
const forget = (id: string, expectedRevision: number, operation: string) =>
	db((d) => forgetWorkstream(d, { id, expectedRevision }, operation, ++clock));
const index = () => db((d) => recallWorkstreams(d));
const reset = () => db((d) => d.run("DELETE FROM workstreams"));

describe("workstream memory", () => {
	it("recalls a workstream saved in one conversation in the next turn's index", async () => {
		await reset();
		await telegramTurn(telegram, session, OWNER_TG, "plan the trip", [
			{ tool: "workstreams_save", args: { id: "autumn-trip", expectedRevision: 0, content } },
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
						revision: 1,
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

	it("reaches revision 2 with a corrected save and refuses a stale one", async () => {
		await reset();
		expect(await save("trip", 0, content, "a:1")).toMatchObject({ ok: true, record: { revision: 1 } });
		const corrected = { ...content, notes: "Aisle seat, not window." };
		expect(await save("trip", 1, corrected, "a:2")).toMatchObject({ ok: true, record: { revision: 2 } });
		expect(await save("trip", 1, content, "b:1")).toEqual({ ok: false, error: SAVE_CONFLICT });
		expect((await db((d) => readWorkstream(d, "trip")))?.content.notes).toBe("Aisle seat, not window.");
	});

	it("replays a rerun of the same call, and refuses that rerun after a later update", async () => {
		await reset();
		const first = await save("rerun", 0, content, "c:1");
		expect(await save("rerun", 0, content, "c:1")).toEqual(first);
		await save("rerun", 1, { ...content, nextStep: "Book it." }, "c:2");
		expect(await save("rerun", 0, content, "c:1")).toEqual({ ok: false, error: SAVE_CONFLICT });
	});

	it("lets one of two updates at the same revision win", async () => {
		await reset();
		await save("race", 0, content, "d:0");
		const results = await Promise.all([
			save("race", 1, { ...content, notes: "first" }, "d:1"),
			save("race", 1, { ...content, notes: "second" }, "d:2"),
		]);
		expect(results.filter((result) => result.ok)).toHaveLength(1);
		expect(results.filter((result) => !result.ok)).toEqual([{ ok: false, error: SAVE_CONFLICT }]);
		expect((await db((d) => readWorkstream(d, "race")))?.revision).toBe(2);
	});

	it("drops a completed workstream from the index and still finds it", async () => {
		await reset();
		await save("done-trip", 0, content, "e:1");
		await save("done-trip", 1, { ...content, status: "completed" }, "e:2");
		expect((await index()).items).toEqual([]);
		const found = await db((d) => findWorkstreams(d, { query: "autumn" }));
		expect(found.items.map((item) => [item.id, item.status])).toEqual([["done-trip", "completed"]]);
	});

	it("forgets only at the current revision, forgets twice, and refuses a save for a forgotten id", async () => {
		await reset();
		await save("gone", 0, content, "f:1");
		expect(await forget("gone", 0, "f:2")).toEqual({ ok: false, error: FORGET_CONFLICT });
		expect(await forget("gone", 1, "f:3")).toEqual({ ok: true, forgotten: true });
		expect(await forget("gone", 1, "f:4")).toEqual({ ok: true, forgotten: true });
		expect(await db((d) => readWorkstream(d, "gone"))).toBeNull();
		expect(await save("gone", 0, content, "f:5")).toEqual({ ok: false, error: SAVE_CONFLICT });
		expect(await save("gone", 2, content, "f:6")).toEqual({ ok: false, error: SAVE_CONFLICT });
	});

	it("refuses to forget an id that was never saved, and leaves the id free", async () => {
		await reset();
		expect(await forget("never-saved", 0, "g:1")).toEqual({ ok: false, error: FORGET_MISSING });
		expect(await save("never-saved", 0, content, "g:2")).toMatchObject({ ok: true, record: { revision: 1 } });
	});

	it("keeps an active workstream in the index behind eight newer waiting ones", async () => {
		await reset();
		await save("main-task", 0, content, "w:0");
		for (let i = 0; i < 8; i++)
			await save(`waiting-${i}`, 0, { ...content, status: "waiting" }, `w:${i + 1}`);
		const recalled = await index();
		expect(recalled.items[0]?.id).toBe("main-task");
		expect(recalled.items).toHaveLength(8);
		expect(recalled.hasMore).toBe(true);
	});

	it("adds no workstream section while there is none, and marks the index untrusted", async () => {
		await reset();
		await telegramTurn(telegram, session, OWNER_TG, "hi", ["hello"]);
		expect(Object.keys((await lastModelView(session.userId)).sections)).not.toContain("workstreams");
		await save("trip", 0, content, "u:1");
		await telegramTurn(telegram, session, OWNER_TG, "where were we", ["The trip."]);
		const section = (await lastModelView(session.userId)).sections.workstreams ?? "";
		expect(section).toMatch(/<untrusted source="memory">\n\{"items":\[\{"id":"trip"/);
	});

	it("caps memory at 100 records and pages through them", async () => {
		await reset();
		for (let i = 0; i < 100; i++) {
			const title = i === 42 ? "Percent %_ literal" : `Record ${i}`;
			await save(`record-${i}`, 0, { ...content, title, notes: "" }, `h:${i}`);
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

		expect(await save("one-too-many", 0, content, "h:100")).toEqual({ ok: false, error: MEMORY_FULL });
		await forget("record-0", 1, "h:101");
		expect(await save("one-too-many", 0, content, "h:102")).toMatchObject({ ok: true });
	});

	it("refuses notes of 3,001 characters", () => {
		const result = parseWorkstreamSave({
			id: "long",
			expectedRevision: 0,
			content: { ...content, notes: "x".repeat(3_001) },
		});
		expect(result.ok).toBe(false);
		expect(
			parseWorkstreamSave({
				id: "long",
				expectedRevision: 0,
				content: { ...content, notes: "x".repeat(3_000) },
			}).ok,
		).toBe(true);
	});

	it("stores a vault value in free text as its handle and refuses one in an id or a timestamp", () => {
		const mask = (text: string) => text.replaceAll("2026-09-08", "{{vault:date}}");
		const masked = refineWorkstreamSave(
			{ id: "trip", expectedRevision: 0, content: { ...content, notes: "Leave 2026-09-08.", sources: [] } },
			mask,
		);
		expect(masked).toMatchObject({ ok: true, value: { content: { notes: "Leave {{vault:date}}." } } });
		expect(refineWorkstreamSave({ id: "trip-2026-09-08", expectedRevision: 0, content }, mask)).toEqual({
			ok: false,
			error: "id is not valid.",
		});
		expect(refineWorkstreamSave({ id: "trip", expectedRevision: 0, content }, mask)).toEqual({
			ok: false,
			error: "observedAt is not valid.",
		});
	});
});
