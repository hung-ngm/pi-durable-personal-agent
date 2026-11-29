import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditRows } from "../src/agent/audit";
import {
	afterFailure,
	afterSave,
	GIVE_UP_MS,
	givenUp,
	NOTHING_SAVED,
	SAVE_AGE_MS,
	type Saved,
	saveDue,
} from "../src/sandbox/workspace";
import {
	eventually,
	fakeTelegram,
	lastToolResults,
	linkTelegram,
	type Session,
	script,
	signIn,
	telegramTurn,
	until,
	update,
	webhook,
	withDb,
} from "./helpers";
import type { SandboxStep, ScriptStep, UserAgent } from "./worker";

const OWNER_TG = 7272;
const CUT_OFF = "sandbox_exec was cut off";

let telegram: ReturnType<typeof fakeTelegram>;
let session: Session;

beforeEach(async () => {
	telegram = fakeTelegram();
	session = await signIn();
	await linkTelegram(session, OWNER_TG);
});

afterEach(async () => {
	telegram.restore();
	await env.DB.batch([env.DB.prepare("DELETE FROM telegram_links"), env.DB.prepare('DELETE FROM "user"')]);
});

const owner = () => env.USER_AGENT.getByName(session.userId);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const exec = (command: string, more: Record<string, number | boolean> = {}): ScriptStep => ({
	tool: "sandbox_exec",
	args: { command, ...more },
});
const turn = (steps: ScriptStep[]) =>
	telegramTurn(telegram, session, OWNER_TG, "run it", [...steps, "Done."]);

const sandbox = (steps: SandboxStep[]) =>
	runInDurableObject(owner(), (instance: UserAgent) => instance.sandboxScript(steps));
const stopResult = (result: { savedBytes: number | null; error: string | null }) =>
	runInDurableObject(owner(), (instance: UserAgent) => instance.sandboxStop(result));
const calls = () => runInDurableObject(owner(), (instance: UserAgent) => instance.sandboxCalls());
const toolAudit = async () =>
	(await withDb(session.userId, (db) => auditRows(db))).filter((row) => row.key.startsWith("tool:"));
const sessions = async () =>
	(
		await withDb(session.userId, (db) =>
			db.all<{ id: string; ended_at: number | null }>(
				"SELECT id, ended_at FROM sandbox_sessions ORDER BY id",
			),
		)
	).map((row) => ({ id: row.id, open: row.ended_at === null }));

describe("sandbox tools", () => {
	it("shows the exit code, then the output inside untrusted tags", async () => {
		await sandbox([{ exitCode: 0, output: "hi\n" }]);
		await turn([exec("echo hi")]);

		expect(await lastToolResults(session.userId)).toEqual([
			{
				name: "sandbox_exec",
				isError: false,
				text: 'Exit code 0.\n<untrusted source="sandbox">\nhi\n\n</untrusted>',
			},
		]);
		expect(await calls()).toMatchObject([{ command: "echo hi", timeoutSeconds: 60, background: false }]);
	});

	it("says when a command hit its time limit or was killed, without marking either an error", async () => {
		await sandbox([
			{ exitCode: 124, output: "" },
			{ exitCode: 137, output: "" },
		]);
		await turn([
			exec("sleep 30", { timeoutSeconds: 3 }),
			exec("trap '' TERM; sleep 60", { timeoutSeconds: 1 }),
		]);

		const results = await lastToolResults(session.userId);
		expect(results.map((result) => result.text.split("\n")[0])).toEqual([
			"Exit code 124. The command hit its 3 s time limit.",
			"Exit code 137. The command was killed, usually because it ignored its time limit.",
		]);
		expect(results.map((result) => result.isError)).toEqual([false, false]);
	});

	it("says how many bytes were cut, and shows the head, the cut line and the tail", async () => {
		const output = `${"h".repeat(3_000)}\n[299988000 bytes cut]\n${"t".repeat(9_000)}`;
		await sandbox([{ exitCode: 0, output, cutBytes: 299_988_000 }]);
		await turn([exec("yes | head -c 300000000")]);

		const [result] = await lastToolResults(session.userId);
		expect(result?.text).toBe(
			`Exit code 0. 299988000 bytes were cut from the middle of the output.\n<untrusted source="sandbox">\n${output}\n</untrusted>`,
		);
	});

	it("writes the audit row before the command runs and settles it after", async () => {
		await sandbox([{ exitCode: 0, output: "ok" }]);
		await turn([exec("ls")]);

		expect(await calls()).toMatchObject([{ command: "ls", auditStatus: "started" }]);
		const rows = await eventually(async () => {
			const rows = await toolAudit();
			return rows[0]?.status === "succeeded" && rows;
		});
		expect(rows).toMatchObject([{ action: "sandbox_exec", status: "succeeded" }]);
	});

	it("ends a command cut off by a restart outcome_unknown, tells the owner once, and does not run it again", async () => {
		await sandbox([{ hang: true }]);
		await script(session.userId, [exec("make deploy"), "After the restart."]);
		await webhook(update(OWNER_TG, { text: "deploy it" }));
		await eventually(async () => (await calls()).length === 1);
		await evictDurableObject(owner());
		await runDurableObjectAlarm(owner());

		await until(() => telegram.sent().some((sent) => sent.includes(CUT_OFF)), 4_000);
		expect(await toolAudit()).toMatchObject([{ action: "sandbox_exec", status: "outcome_unknown" }]);
		await pause(300);
		expect(telegram.sent().filter((sent) => sent.includes(CUT_OFF))).toHaveLength(1);
		expect(await calls()).toHaveLength(1);
	});

	it("fails a call the sandbox could not answer, keeps the reason, and settles the audit row failed", async () => {
		await sandbox([{ fail: "Container failed to start" }]);
		await turn([exec("ls")]);

		expect(await lastToolResults(session.userId)).toEqual([
			{
				name: "sandbox_exec",
				isError: true,
				text: "The sandbox call failed (Container failed to start), so the command may still have run. Check for its effects before you run it again.",
			},
		]);
		const rows = await eventually(async () => {
			const rows = await toolAudit();
			return rows[0]?.status === "failed" && rows;
		});
		expect(rows).toMatchObject([{ action: "sandbox_exec", status: "failed" }]);
	});

	it("closes the old session when a new one starts, and the open one on sandbox_stop", async () => {
		await sandbox([
			{ exitCode: 0, output: "", session: "first" },
			{ exitCode: 0, output: "", session: "second" },
		]);
		await turn([exec("true"), exec("true")]);
		expect(await sessions()).toEqual([
			{ id: "first", open: false },
			{ id: "second", open: true },
		]);

		await turn([{ tool: "sandbox_stop", args: {} }]);
		expect(await sessions()).toEqual([
			{ id: "first", open: false },
			{ id: "second", open: false },
		]);
	});

	it("adds a failing or lost save of /workspace to the sandbox_exec result", async () => {
		await sandbox([
			{ exitCode: 0, output: "a", saveError: { kind: "failing", error: "R2 down" } },
			{ exitCode: 0, output: "b", saveError: { kind: "lost", error: "R2 down" } },
		]);
		await turn([exec("echo a"), exec("echo b")]);

		expect(
			(await lastToolResults(session.userId)).map((result) => result.text.split("\n").slice(0, 2)),
		).toEqual([
			[
				"Exit code 0.",
				"The last save of /workspace failed (R2 down), so the work since the last good save is not kept yet.",
			],
			[
				"Exit code 0.",
				"The sandbox stopped while its saves were failing (R2 down), so the work in /workspace since the last good save is lost.",
			],
		]);
	});

	it("reports the saved size on sandbox_stop", async () => {
		await stopResult({ savedBytes: 4_096, error: null });
		await turn([{ tool: "sandbox_stop", args: {} }]);

		expect(await lastToolResults(session.userId)).toEqual([
			{
				name: "sandbox_stop",
				isError: false,
				text: "Saved /workspace (4096 bytes stored) and stopped the sandbox. The next command starts a fresh one with /workspace restored.",
			},
		]);
	});

	it("keeps the session open when the save before a stop failed", async () => {
		await sandbox([{ exitCode: 0, output: "", session: "kept" }]);
		await stopResult({ savedBytes: null, error: "R2 down" });
		await turn([exec("true"), { tool: "sandbox_stop", args: {} }]);

		const [, stop] = await lastToolResults(session.userId);
		expect(stop).toEqual({
			name: "sandbox_stop",
			isError: true,
			text: "The save of /workspace failed (R2 down), so the sandbox was not stopped and keeps its files. It tries the save again, and stops anyway after 6 hours of failed saves.",
		});
		expect(await sessions()).toEqual([{ id: "kept", open: true }]);
	});

	it("reads back a file it wrote", async () => {
		await turn([
			{ tool: "sandbox_write", args: { path: "notes/a.txt", content: "hello" } },
			{ tool: "sandbox_read", args: { path: "notes/a.txt" } },
		]);

		expect(await lastToolResults(session.userId)).toEqual([
			{ name: "sandbox_write", isError: false, text: "Wrote notes/a.txt." },
			{ name: "sandbox_read", isError: false, text: '<untrusted source="sandbox">\nhello\n</untrusted>' },
		]);
	});
});

const record = (id: string) =>
	({ id, dir: "/workspace", size: 10, sha256: "0", format: "tar+zstd/1" }) as const;

describe("workspace save rules", () => {
	const savedAt = (at: number): Saved => ({ ...NOTHING_SAVED, last: { record: record("a"), at } });

	it("is due when the later of the last save and the session start is over 15 minutes old", () => {
		expect(saveDue(savedAt(1_000), 0, 1_000 + SAVE_AGE_MS)).toBe(false);
		expect(saveDue(savedAt(1_000), 0, 1_001 + SAVE_AGE_MS)).toBe(true);
		expect(saveDue(savedAt(0), 5_000, 5_000 + SAVE_AGE_MS)).toBe(false);
		expect(saveDue(savedAt(0), 5_000, 5_001 + SAVE_AGE_MS)).toBe(true);
		expect(saveDue(NOTHING_SAVED, 5_000, 5_000 + SAVE_AGE_MS)).toBe(false);
	});

	it("gives up 6 hours after the first failure of a failing save", () => {
		const failing = afterFailure(NOTHING_SAVED, "boom", 1_000);
		expect(givenUp(NOTHING_SAVED, 1_000 + GIVE_UP_MS)).toBe(false);
		expect(givenUp(failing, 999 + GIVE_UP_MS)).toBe(false);
		expect(givenUp(failing, 1_000 + GIVE_UP_MS)).toBe(true);
	});

	it("keeps the time of the first failure while saves keep failing", () => {
		const twice = afterFailure(afterFailure(NOTHING_SAVED, "first", 1_000), "second", 9_000);
		expect(twice.failed).toEqual({ kind: "failing", error: "second", since: 1_000 });
		const afterLost: Saved = { ...NOTHING_SAVED, failed: { kind: "lost", error: "old", since: 1_000 } };
		expect(afterFailure(afterLost, "new", 9_000).failed).toEqual({
			kind: "failing",
			error: "new",
			since: 9_000,
		});
	});

	it("moves the last save into stale, clears a failing save, and keeps a lost notice", () => {
		const first = afterSave(afterFailure(NOTHING_SAVED, "boom", 1_000), record("a"), 2_000);
		expect(first).toEqual({ last: { record: record("a"), at: 2_000 }, stale: [], failed: null });
		const second = afterSave(first, record("b"), 3_000);
		expect(second).toEqual({ last: { record: record("b"), at: 3_000 }, stale: [record("a")], failed: null });
		const lost: Saved = { ...second, failed: { kind: "lost", error: "gone", since: 1_000 } };
		expect(afterSave(lost, record("c"), 4_000)).toEqual({
			last: { record: record("c"), at: 4_000 },
			stale: [record("a"), record("b")],
			failed: { kind: "lost", error: "gone", since: 1_000 },
		});
	});
});
