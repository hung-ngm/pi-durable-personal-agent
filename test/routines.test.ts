import { evictDurableObject, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Routine, Timing } from "../shared/contracts";
import { auditRows } from "../src/agent/core/effects";
import { type RoutineRun, replyTask } from "../src/agent/core/reply";
import { openQuestion } from "../src/agent/domains/routines/questions";
import { STALE_RUN_MS } from "../src/agent/domains/routines/routines";
import { latestRun, nextRun } from "../src/agent/domains/routines/timing";
import { routineTools } from "../src/agent/domains/routines/tools";

import {
	eventually,
	fakeTelegram,
	lastToolResults,
	linkTelegram,
	ORIGIN,
	type Session,
	script,
	signIn,
	until,
	update,
	webhook,
	withDb,
} from "./helpers";
import type { ScriptStep, UserAgent } from "./worker";

const OWNER_TG = 6262;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let telegram: ReturnType<typeof fakeTelegram>;
let session: Session;

beforeAll(async () => {
	telegram = fakeTelegram();
	session = await signIn();
	await linkTelegram(session, OWNER_TG);
});

afterEach(() => runInDurableObject(owner(), (instance: UserAgent) => instance.forgetRoutines()));

afterAll(() => telegram.restore());

const owner = () => env.USER_AGENT.getByName(session.userId);
const clock = () => runInDurableObject(owner(), (instance: UserAgent) => instance.clock());
const travel = (ms: number) => runInDurableObject(owner(), (instance: UserAgent) => instance.travel(ms));
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const count = (text: string) => telegram.sent().filter((sent) => sent === text).length;

async function routines(): Promise<Routine[]> {
	const response = await SELF.fetch(`${ORIGIN}/api/memory`, { headers: { Cookie: session.cookie } });
	return ((await response.json()) as { routines: Routine[] }).routines;
}

async function schedule(args: Record<string, unknown>, ...runs: ScriptStep[]): Promise<void> {
	const confirmation = `Scheduled ${crypto.randomUUID()}`;
	await script(session.userId, [{ tool: "create_routine", args: args as never }, confirmation, ...runs]);
	await webhook(update(OWNER_TG, { text: "please schedule this" }));
	await until(() => telegram.sent().includes(confirmation));
}

async function afterDowntime(ms: number): Promise<void> {
	await travel(ms);
	await evictDurableObject(owner());
	await runDurableObjectAlarm(owner());
}

const hourly = (missed_run: "skip" | "run_once") => ({
	title: "Hourly check",
	instruction: "Check in with the owner.",
	timing: { kind: "interval", every_minutes: 60 },
	missed_run,
});

describe("routines", () => {
	it("fires a reminder after eviction with nobody connected", async () => {
		const at = new Date((await clock()) + MINUTE).toISOString();
		await schedule(
			{ title: "Stretch", instruction: "Remind the owner to stretch.", timing: { kind: "once", at } },
			"Time to stretch.",
		);
		await afterDowntime(MINUTE + 1_000);
		await until(() => telegram.sent().includes("Time to stretch."));
		expect((await routines()).map((r) => r.status)).toEqual(["done"]);
	});

	it("starts one task when the alarm and the cron watchdog overlap", async () => {
		const at = new Date((await clock()) + MINUTE).toISOString();
		await schedule(
			{ title: "Water", instruction: "Remind the owner to drink water.", timing: { kind: "once", at } },
			"Drink water.",
			"Drink water again.",
		);
		await travel(MINUTE + 1_000);
		await runInDurableObject(owner(), async (instance: UserAgent) => {
			await Promise.all([instance.runAlarmIfLost(), instance.runAlarmIfLost()]);
		});
		await until(() => telegram.sent().includes("Drink water."));
		await pause(500);
		expect(telegram.sent()).not.toContain("Drink water again.");
	});

	it("skips runs missed during downtime under the skip rule", async () => {
		await schedule(hourly("skip"), "should not run");
		await afterDowntime(3 * HOUR + 10 * MINUTE);
		await pause(500);
		expect(telegram.sent()).not.toContain("should not run");
		const [routine] = await routines();
		expect(routine?.nextRunAt).toBeGreaterThan(await clock());
	});

	it("runs once for all runs missed during downtime under the run_once rule", async () => {
		await schedule(hourly("run_once"), "Ran once.", "Ran twice.");
		await afterDowntime(3 * HOUR + 10 * MINUTE);
		await until(() => telegram.sent().includes("Ran once."));
		await runDurableObjectAlarm(owner());
		await pause(500);
		expect(count("Ran once.")).toBe(1);
		expect(telegram.sent()).not.toContain("Ran twice.");
	});

	it("pauses a routine after ten failures in a row", async () => {
		await schedule(
			{ title: "Flaky", instruction: "Do the flaky thing.", timing: { kind: "interval", every_minutes: 1 } },
			...Array.from({ length: 11 }, () => ({ providerError: true }) as const),
		);
		const failures = () =>
			telegram.sent().filter((sent) => sent.startsWith("I could not answer that")).length;
		const before = failures();
		for (let run = 1; run <= 10; run++) {
			await travel(MINUTE);
			await runDurableObjectAlarm(owner());
			await until(() => failures() === before + run);
		}
		expect((await routines()).map((r) => [r.status, r.failures])).toEqual([["paused", 10]]);
		await travel(MINUTE);
		await runDurableObjectAlarm(owner());
		await pause(500);
		expect(failures()).toBe(before + 10);
	});

	it("parks a run on a question and resumes it with the owner's answer", async () => {
		const at = new Date((await clock()) + MINUTE).toISOString();
		await schedule(
			{ title: "Drink", instruction: "Ask what the owner wants to drink.", timing: { kind: "once", at } },
			{ tool: "ask_user", args: { question: "Tea or coffee?" } },
			"Tea is on its way.",
		);
		await afterDowntime(MINUTE + 1_000);
		await until(() => telegram.sent().some((sent) => sent.startsWith("Tea or coffee?")));
		const asked = await eventually(async () =>
			(await withDb(session.userId, (db) => auditRows(db))).find((row) => row.key.startsWith("ask_user:")),
		);
		expect(asked).toMatchObject({ action: "telegram_send", status: "succeeded" });

		await evictDurableObject(owner());
		const answer = update(OWNER_TG, { text: "tea please" });
		await webhook(answer);
		await webhook(answer);
		await until(() => telegram.sent().includes("Tea is on its way."));
		expect(await runInDurableObject(owner(), (instance: UserAgent) => instance.lastRequest())).toContain(
			"The owner answered: tea please",
		);
		await pause(500);
		expect(telegram.sent()).not.toContain("unscripted");
	});

	it("keeps a web chat message in the main chat while a run waits for a Telegram answer", async () => {
		const at = new Date((await clock()) + MINUTE).toISOString();
		await schedule(
			{ title: "Snack", instruction: "Ask what the owner wants to eat.", timing: { kind: "once", at } },
			{ tool: "ask_user", args: { question: "Toast or fruit?" } },
			"Main chat answer.",
			"Toast it is.",
		);
		await afterDowntime(MINUTE + 1_000);
		await until(() => telegram.sent().some((sent) => sent.startsWith("Toast or fruit?")));
		await runInDurableObject(owner(), (instance: UserAgent) =>
			instance.receive(session.userId, {
				id: `web:${crypto.randomUUID()}`,
				channel: "web",
				kind: "message",
				text: "what is on today?",
			}),
		);
		for (let tries = 0; ; tries++) {
			const request = await runInDurableObject(owner(), (instance: UserAgent) => instance.lastRequest());
			if (request.includes("what is on today?")) break;
			if (tries > 200) throw new Error("The web message never reached the main chat");
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		const open = await withDb(session.userId, (db) =>
			db.get<{ status: string }>("SELECT status FROM questions WHERE text = 'Toast or fruit?'"),
		);
		expect(open?.status).toBe("open");
		await webhook(update(OWNER_TG, { text: "toast" }));
		await until(() => telegram.sent().includes("Toast it is."));
		expect(await runInDurableObject(owner(), (instance: UserAgent) => instance.lastRequest())).toContain(
			"The owner answered: toast",
		);
	});

	it("passes a Telegram reply to the main chat when the asking run has ended", async () => {
		const now = await clock();
		await withDb(session.userId, async (db) => {
			await db.run("UPDATE questions SET status = 'closed' WHERE status = 'open'");
			const ended = await db.get<{ id: number }>("SELECT id FROM pi_tasks WHERE status = 'terminal' LIMIT 1");
			expect(ended).toBeDefined();
			await openQuestion(db, {
				id: crypto.randomUUID(),
				taskId: (ended?.id ?? 0) as never,
				text: "Still there?",
				askedAt: now,
				expiresAt: now + HOUR,
			});
		});
		await script(session.userId, ["Got your message."]);
		await webhook(update(OWNER_TG, { text: "an unrelated message" }));
		await until(() => telegram.sent().includes("Got your message."));
	});

	it("closes a question when its ask_user call is cancelled", async () => {
		const status = await withDb(session.userId, async (db) => {
			const id = crypto.randomUUID();
			await openQuestion(db, {
				id,
				taskId: 1 as never,
				text: "Cancel me?",
				askedAt: 0,
				expiresAt: Date.now() + HOUR,
			});
			const ask = routineTools({ db } as never).find((entry) => entry.tool.name === "ask_user");
			await ask?.tool.cancel?.(
				{ question: "Cancel me?" },
				{ memo: async () => id } as never,
				undefined as never,
			);
			return db.get<{ status: string }>("SELECT status FROM questions WHERE id = ?", id);
		});
		expect(status?.status).toBe("closed");
	});

	it("refuses a time whose only zone is a word", async () => {
		const confirmation = `Refused ${crypto.randomUUID()}`;
		await script(session.userId, [
			{
				tool: "create_routine",
				args: {
					title: "Zurich",
					instruction: "Say hi.",
					timing: { kind: "once", at: "2030-12-01 09:00 (Zurich time)" },
				},
			},
			confirmation,
		]);
		await webhook(update(OWNER_TG, { text: "remind me at nine Zurich time" }));
		await until(() => telegram.sent().includes(confirmation));
		const result = (await lastToolResults(session.userId)).at(-1);
		expect(result).toMatchObject({ name: "create_routine", isError: true });
		expect(await routines()).toEqual([]);
	});

	it("audits creating and deleting a routine", async () => {
		await schedule(hourly("skip"));
		const [routine] = await routines();
		expect(routine).toBeDefined();
		const deleted = `Deleted ${crypto.randomUUID()}`;
		await script(session.userId, [{ tool: "delete_routine", args: { id: routine?.id ?? "" } }, deleted]);
		await webhook(update(OWNER_TG, { text: "delete that routine" }));
		await until(() => telegram.sent().includes(deleted));
		const audited = (await withDb(session.userId, (db) => auditRows(db)))
			.filter((row) => row.key.startsWith("tool:"))
			.map(({ action, status }) => ({ action, status }));
		expect(audited).toEqual(
			expect.arrayContaining([
				{ action: "create_routine", status: "succeeded" },
				{ action: "delete_routine", status: "succeeded" },
			]),
		);
	});

	it("arms the heartbeat on the same clock as routine due times", async () => {
		await travel(HOUR);
		const { alarm, now } = await runInDurableObject(owner(), async (instance: UserAgent, state) => {
			await instance.dismissVaultSetup("no-such-setup");
			return { alarm: await state.storage.getAlarm(), now: instance.clock() };
		});
		expect(alarm).toBeGreaterThan(now);
	});

	it("resumes a paused routine from its next slot with no failures", async () => {
		await schedule(hourly("skip"));
		const [routine] = await routines();
		const id = routine?.id ?? "";
		await withDb(session.userId, (db) =>
			db.run("UPDATE routines SET status = 'paused', failures = 10, next_run_at = 0 WHERE id = ?", id),
		);
		await travel(3 * HOUR);
		const resumed = `Resumed ${crypto.randomUUID()}`;
		await script(session.userId, [{ tool: "resume_routine", args: { id } }, resumed]);
		await webhook(update(OWNER_TG, { text: "resume it" }));
		await until(() => telegram.sent().includes(resumed));
		const [after] = await routines();
		expect([after?.status, after?.failures]).toEqual(["active", 0]);
		expect(after?.nextRunAt).toBeGreaterThan(await clock());
	});

	it("counts a run whose reply Telegram rejects as a failure", async () => {
		const at = new Date((await clock()) + MINUTE).toISOString();
		await schedule(
			{ title: "Blocked", instruction: "Say hello.", timing: { kind: "once", at } },
			"Blocked reply.",
		);
		const blocked = {
			status: 403,
			body: { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" },
		};
		telegram.respond("sendMessage", blocked);
		await travel(MINUTE + 1_000);
		await runDurableObjectAlarm(owner());
		await eventually(async () => (await routines())[0]?.failures === 1, 4_000);
	});

	it("settles an aborted routine reply as failed", async () => {
		const settled: [RoutineRun, boolean][] = [];
		const media = {
			extract: (text: string) => ({ text, ids: [] }),
			find: async () => [],
			load: async () => null,
		};
		const task = replyTask(
			{ limits: { perChatPerSecond: 1 } } as never,
			{} as never,
			async (run, succeeded) => {
				settled.push([run, succeeded]);
			},
			(text) => text,
			media,
		);
		const commits: unknown[] = [];
		const runtime = { commit: async (step: () => unknown) => commits.push(step()) };
		const routine = { routineId: "r1", scheduledAt: 1 };
		await task.definition.abort(
			{ id: "t1", input: { requestId: "r1", content: "", chatId: null, routine } } as never,
			runtime as never,
			undefined as never,
		);
		expect(settled).toEqual([[routine, false]]);
		expect(commits).toEqual([{ status: "terminal", outcome: { status: "aborted" } }]);
	});

	it("fails a run stuck running past STALE_RUN_MS and pauses on the tenth failure", async () => {
		await schedule(hourly("skip"), { hangUntilAborted: true });
		const [routine] = await routines();
		const status = () =>
			withDb(session.userId, (db) =>
				db.get<{ status: string }>("SELECT status FROM routine_runs WHERE routine_id = ?", routine?.id ?? ""),
			);
		await travel(HOUR + MINUTE);
		await runDurableObjectAlarm(owner());
		await eventually(async () => (await status())?.status === "running");
		await withDb(session.userId, (db) =>
			db.run("UPDATE routines SET failures = 9 WHERE id = ?", routine?.id ?? ""),
		);
		await travel(STALE_RUN_MS);
		await runDurableObjectAlarm(owner());
		expect((await status())?.status).toBe("failed");
		expect((await routines()).map((r) => [r.status, r.failures])).toEqual([["paused", 10]]);
	});
});

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());

describe("routine timing", () => {
	const nineInNewYork: Timing = { kind: "calendar", repeat: "daily", time: "09:00", tz: "America/New_York" };

	it.each([
		["the day DST ends", nineInNewYork, "2026-10-31T14:00:00Z", "2026-11-01T14:00:00.000Z"],
		["the day after DST ends", nineInNewYork, "2026-11-01T15:00:00Z", "2026-11-02T14:00:00.000Z"],
		["the day DST starts", nineInNewYork, "2026-03-07T15:00:00Z", "2026-03-08T13:00:00.000Z"],
		[
			"a time a DST gap skips, an hour later",
			{ kind: "calendar", repeat: "daily", time: "02:30", tz: "America/New_York" },
			"2026-03-07T12:00:00Z",
			"2026-03-08T07:30:00.000Z",
		],
		[
			"a time a 30-minute DST gap skips, half an hour later",
			{ kind: "calendar", repeat: "daily", time: "02:15", tz: "Australia/Lord_Howe" },
			"2026-10-03T12:00:00Z",
			"2026-10-03T15:45:00.000Z",
		],
		[
			"a time the end of DST repeats in New York, the first one",
			{ kind: "calendar", repeat: "daily", time: "01:30", tz: "America/New_York" },
			"2026-10-31T12:00:00Z",
			"2026-11-01T05:30:00.000Z",
		],
		[
			"a time the end of DST repeats in London, the first one",
			{ kind: "calendar", repeat: "daily", time: "01:30", tz: "Europe/London" },
			"2026-10-24T12:00:00Z",
			"2026-10-25T00:30:00.000Z",
		],
		[
			"weekdays, from a Friday evening to Monday",
			{ kind: "calendar", repeat: "weekdays", time: "09:00", tz: "Asia/Ho_Chi_Minh" },
			"2026-11-27T12:00:00Z",
			"2026-11-30T02:00:00.000Z",
		],
		[
			"weekly, on the named weekday",
			{ kind: "calendar", repeat: "weekly", weekday: 3, time: "18:30", tz: "Europe/London" },
			"2026-11-25T19:00:00Z",
			"2026-12-02T18:30:00.000Z",
		],
		[
			"an interval, from its anchor and not from the last run",
			{ kind: "interval", anchoredAt: at("2026-09-01T12:00:00Z"), everyMinutes: 60 },
			"2026-09-01T13:07:00Z",
			"2026-09-01T14:00:00.000Z",
		],
		[
			"once, still ahead",
			{ kind: "once", at: at("2026-12-01T00:00:00Z") },
			"2026-11-30T00:00:00Z",
			"2026-12-01T00:00:00.000Z",
		],
		[
			"once, already past",
			{ kind: "once", at: at("2026-12-01T00:00:00Z") },
			"2026-12-01T00:00:00Z",
			undefined,
		],
	] as const)("finds the next run: %s", (_name, timing, after, expected) => {
		expect(iso(nextRun(timing as Timing, at(after)))).toBe(expected);
	});

	it.each([
		[
			"the latest elapsed interval",
			{ kind: "interval", anchoredAt: at("2026-09-01T13:00:00Z"), everyMinutes: 60 },
			"2026-09-08T13:30:00Z",
			"2026-09-08T13:00:00.000Z",
		],
		["the latest nine o'clock", nineInNewYork, "2026-11-25T13:00:00Z", "2026-11-24T14:00:00.000Z"],
		[
			"a once run that has passed",
			{ kind: "once", at: at("2026-12-01T00:00:00Z") },
			"2026-12-02T00:00:00Z",
			"2026-12-01T00:00:00.000Z",
		],
		[
			"nothing before an interval's anchor",
			{ kind: "interval", anchoredAt: at("2026-12-01T00:00:00Z"), everyMinutes: 5 },
			"2026-11-30T00:00:00Z",
			undefined,
		],
	] as const)("finds the latest run: %s", (_name, timing, when, expected) => {
		expect(iso(latestRun(timing as Timing, at(when)))).toBe(expected);
	});
});
