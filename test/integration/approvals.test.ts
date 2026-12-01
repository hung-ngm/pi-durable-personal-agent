import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AuditRow, auditPage } from "../../src/agent/core/effects";
import { replyTask } from "../../src/agent/core/reply";
import type { Approval } from "../../src/agent/domains/approvals/approvals";
import { devToolsEnabled } from "../../src/agent/runtime";
import { script, withDb } from "../support/agent";
import { type Session, signIn } from "../support/auth";
import { fakeTelegram, linkTelegram, tap, update, webhook } from "../support/telegram";
import { eventually, until } from "../support/wait";
import type { ScriptStep, UserAgent } from "../worker";

const OWNER_TG = 5151;
const STRANGER_TG = 909;
const MINUTE = 60_000;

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
const echo = (text: string): ScriptStep => ({ tool: "dev_risky_echo", args: { text } });

type Buttons = { inline_keyboard: { text: string; callback_data: string }[][] };

function approvalMessages() {
	return telegram.calls
		.filter((call) => call.method === "sendMessage" && call.body.reply_markup !== undefined)
		.map((call) => {
			const [approve, deny] = (call.body.reply_markup as Buttons).inline_keyboard[0] ?? [];
			return { text: call.body.text as string, approve: approve?.callback_data, deny: deny?.callback_data };
		});
}

async function asked(count = 1) {
	return until(() => approvalMessages()[count - 1]);
}

function answers(): string[] {
	return telegram.calls
		.filter((call) => call.method === "answerCallbackQuery")
		.map((call) => call.body.text as string);
}

async function approvals(): Promise<Approval[]> {
	return withDb(session.userId, (db) =>
		db.all<Approval>("SELECT id, status, arguments, tool FROM approvals ORDER BY created_at"),
	);
}

async function audit(): Promise<AuditRow[]> {
	return withDb(session.userId, async (db) => (await auditPage(db, undefined, 100)).rows);
}

const toolAudit = async () => (await audit()).filter((row) => row.key.startsWith("tool:"));

async function echoResults(): Promise<number> {
	const request = await runInDurableObject(owner(), (instance: UserAgent) => instance.lastRequest());
	return request.split("Echo: ").length - 1;
}

async function say(text: string): Promise<void> {
	await webhook(update(OWNER_TG, { text }));
}

describe("approval gate", () => {
	it("pauses a risky tool, survives eviction, and runs it once with the original arguments after a tap", async () => {
		await script(session.userId, [echo("hello"), "Echoed."]);
		await say("echo hello");
		const message = await asked();
		expect(message.text).toContain('dev_risky_echo\n{"text":"hello"}');
		expect(message.text).toContain("New messages wait until you decide.");
		expect((await approvals()).map((row) => row.status)).toEqual(["pending"]);
		expect(await toolAudit()).toEqual([]);

		await evictDurableObject(owner());
		await webhook(tap(OWNER_TG, message.approve ?? ""));
		await until(() => telegram.sent().includes("Echoed."));

		expect(answers()).toEqual(["Approved."]);
		expect((await approvals()).map((row) => row.status)).toEqual(["approved"]);
		expect(await echoResults()).toBe(1);
		const [row] = await toolAudit();
		expect(row).toMatchObject({ action: "dev_risky_echo", detail: '{"text":"hello"}', status: "succeeded" });
		const edit = telegram.calls.find((call) => call.method === "editMessageText");
		expect(edit?.body.text).toContain("Approved.");
		expect(edit?.body.reply_markup).toBeUndefined();
	});

	it("blocks a denied call and writes a blocked audit row", async () => {
		await script(session.userId, [echo("no"), "Not done."]);
		await say("echo no");
		const message = await asked();
		await webhook(tap(OWNER_TG, message.deny ?? ""));
		await until(() => telegram.sent().includes("Not done."));

		expect(answers()).toEqual(["Denied."]);
		const [denied] = await approvals();
		expect(denied?.status).toBe("denied");
		expect(await echoResults()).toBe(0);
		expect(await toolAudit()).toMatchObject([
			{ status: "blocked", approvalId: denied?.id, outcome: expect.stringContaining("denied") },
		]);
	});

	it("expires an unanswered request after 30 minutes and blocks the call", async () => {
		await script(session.userId, [echo("late"), "Nobody answered."]);
		await say("echo late");
		const message = await asked();
		await runInDurableObject(owner(), (instance: UserAgent) => instance.travel(31 * MINUTE));
		await evictDurableObject(owner());
		await runDurableObjectAlarm(owner());
		await until(() => telegram.sent().includes("Nobody answered."));

		expect((await approvals()).map((row) => row.status)).toEqual(["expired"]);
		expect(await toolAudit()).toMatchObject([
			{ status: "blocked", outcome: expect.stringContaining("30 minutes") },
		]);
		await webhook(tap(OWNER_TG, message.approve ?? ""));
		await until(() => answers().length === 1);
		expect(answers()[0]).toContain("Expired");
		expect(await echoResults()).toBe(0);
	});

	it("refuses a tap that arrives after the request expired but before the alarm closed it", async () => {
		await script(session.userId, [echo("too late"), "Never ran."]);
		await say("echo too late");
		const message = await asked();
		await runInDurableObject(owner(), (instance: UserAgent) => instance.travel(31 * MINUTE));
		await webhook(tap(OWNER_TG, message.approve ?? ""));
		await until(() => answers().length === 1);

		expect(answers()[0]).toContain("Expired");
		expect((await approvals()).map((row) => row.status)).toEqual(["expired"]);
		await pause(300);
		expect(await echoResults()).toBe(0);
	});

	it("asks again when the arguments change", async () => {
		await script(session.userId, [echo("first"), echo("second"), "Both handled."]);
		await say("echo twice");
		await webhook(tap(OWNER_TG, (await asked(1)).approve ?? ""));
		const second = await asked(2);
		expect(second.text).toContain('{"text":"second"}');
		expect(second.approve).not.toBe(approvalMessages()[0]?.approve);
		await webhook(tap(OWNER_TG, second.deny ?? ""));
		await until(() => telegram.sent().includes("Both handled."));

		expect((await approvals()).map((row) => [row.arguments, row.status])).toEqual([
			['{"text":"first"}', "approved"],
			['{"text":"second"}', "denied"],
		]);
		expect(await echoResults()).toBe(1);
	});

	it("refuses a decision from anyone but the owner", async () => {
		await script(session.userId, [echo("mine"), "Done."]);
		await say("echo mine");
		const message = await asked();
		const [pending] = await approvals();

		const note = await runInDurableObject(owner(), (instance: UserAgent) =>
			instance.receive("someone-else", {
				id: "web:decision:x",
				channel: "web",
				kind: "decision",
				approvalId: pending?.id ?? "",
				allow: true,
			}),
		);
		expect(note).toBe("Only the owner can decide.");
		await webhook(tap(STRANGER_TG, message.approve ?? ""));
		await pause(300);
		expect(answers()).toEqual([]);
		expect((await approvals()).map((row) => row.status)).toEqual(["pending"]);
		expect(await echoResults()).toBe(0);
	});

	it("changes nothing on a tap at a decided request", async () => {
		await script(session.userId, [echo("once"), "Ran once."]);
		await say("echo once");
		const message = await asked();
		await webhook(tap(OWNER_TG, message.approve ?? ""));
		await until(() => telegram.sent().includes("Ran once."));
		await webhook(tap(OWNER_TG, message.deny ?? ""));
		await webhook(tap(OWNER_TG, message.approve ?? ""));

		expect(answers()).toEqual(["Approved.", "Already decided: Approved.", "Already decided: Approved."]);
		expect((await approvals()).map((row) => row.status)).toEqual(["approved"]);
		expect(await echoResults()).toBe(1);
	});
});

describe("a message sent during a pending approval", () => {
	it.each([
		["approve", "Echoed."],
		["deny", "Not echoed."],
		["expire", "Nobody answered."],
	] as const)("waits, then gets its own reply after the owner chooses %s", async (choice, outcome) => {
		await script(session.userId, [echo("wait"), outcome, "Reply to the waiting message."]);
		await say("echo wait");
		const message = await asked();
		await say("are you there?");
		await pause(500);
		expect(telegram.sent().filter((sent) => !sent.startsWith("Approve this action?"))).toEqual([
			"Linked. Text me here any time.",
		]);
		expect((await approvals()).map((row) => row.status)).toEqual(["pending"]);

		await evictDurableObject(owner());
		if (choice === "expire") {
			await runInDurableObject(owner(), (instance: UserAgent) => instance.travel(31 * MINUTE));
			await runDurableObjectAlarm(owner());
		} else {
			await webhook(tap(OWNER_TG, (choice === "approve" ? message.approve : message.deny) ?? ""));
		}
		await until(() => telegram.sent().includes("Reply to the waiting message."));

		const replies = telegram.sent().filter((sent) => sent === outcome || sent.startsWith("Reply to"));
		expect(replies).toEqual([outcome, "Reply to the waiting message."]);
		expect(await echoResults()).toBe(choice === "approve" ? 1 : 0);
	});
});

describe("audited sends", () => {
	it("writes an audit row for every reply chunk sent to Telegram", async () => {
		await script(session.userId, ["Plain reply."]);
		await say("hello");
		await until(() => telegram.sent().includes("Plain reply."));
		const sends = await eventually(async () => {
			const rows = (await audit()).filter((row) => row.key.startsWith("reply:"));
			return rows[0]?.status === "succeeded" && rows;
		});
		expect(sends).toMatchObject([{ action: "telegram_send", status: "succeeded" }]);
	});

	it("marks a send cut off by a crash outcome_unknown and does not retry it", async () => {
		await script(session.userId, ["Lost in flight."]);
		telegram.hang("sendMessage");
		await say("hello");
		await until(() => telegram.calls.some((call) => call.body.text === "Lost in flight."));
		await evictDurableObject(owner());
		await runDurableObjectAlarm(owner());

		const sends = await eventually(async () => {
			const rows = (await audit()).filter((row) => row.key.startsWith("reply:"));
			return rows[0]?.status === "outcome_unknown" && rows;
		});
		expect(sends).toHaveLength(1);
		await pause(300);
		expect(telegram.calls.filter((call) => call.body.text === "Lost in flight.")).toHaveLength(1);
	});

	it("tells the owner when a reply chunk ends outcome_unknown", async () => {
		await script(session.userId, ["Maybe delivered."]);
		telegram.hang("sendMessage");
		await say("hello");
		await until(() => telegram.calls.some((call) => call.body.text === "Maybe delivered."));
		await evictDurableObject(owner());
		await runDurableObjectAlarm(owner());

		await until(() => telegram.sent().some((sent) => sent.includes("may not have reached you")), 4_000);
		expect(telegram.calls.filter((call) => call.body.text === "Maybe delivered.")).toHaveLength(1);
	});

	it("tells the owner when a tool a crash cut off ends outcome_unknown", async () => {
		await script(session.userId, [{ tool: "send_message", args: { text: "Cut off." } }, "After the crash."]);
		telegram.hang("sendMessage");
		await say("message me");
		await until(() => telegram.calls.some((call) => call.body.text === "Cut off."));
		await evictDurableObject(owner());
		await runDurableObjectAlarm(owner());

		await until(() => telegram.sent().some((sent) => sent.includes("send_message was cut off")), 4_000);
		expect(await toolAudit()).toMatchObject([{ action: "send_message", status: "outcome_unknown" }]);
		expect(telegram.calls.filter((call) => call.body.text === "Cut off.")).toHaveLength(1);
	});

	it("finishes a reply with no chunks and no images without sending or looping", async () => {
		const calls: string[] = [];
		const channel = {
			id: "telegram" as const,
			limits: { perChatPerSecond: 1, maxTextLength: 4096 },
			chunk: () => [],
			send: async () => {
				calls.push("send");
				return { kind: "sent" } as const;
			},
		};
		const effects = {
			run: async () => {
				calls.push("effect");
				throw new Error("no effect expected");
			},
		};
		const media = {
			extract: (text: string) => ({ text, ids: [] }),
			find: async () => [],
			load: async () => null,
		};
		const task = replyTask(
			channel,
			effects,
			async () => undefined,
			(text) => text,
			media,
		);
		const runtime = {
			now: () => 0,
			commit: async (step: () => unknown) => {
				calls.push(JSON.stringify(step()));
			},
			sleepUntil: async () => calls.push("sleep"),
		};
		const checkpoint = { phase: "send", chatId: "1", chunks: [], images: [], next: 0 };
		await task.definition.phases.send?.(
			{ id: "t1", input: { requestId: "r1" }, state: { checkpoint } } as never,
			runtime as never,
			undefined as never,
		);
		expect(calls).toEqual([
			JSON.stringify({ status: "terminal", outcome: { status: "completed", result: { delivery: "sent" } } }),
		]);
	});

	it("gives up a send after a bounded number of 429 retries", async () => {
		await script(session.userId, ["Never through."]);
		const busy = {
			status: 429,
			body: { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 0 } },
		};
		telegram.respond("sendMessage", ...Array.from({ length: 30 }, () => busy));
		await say("hello");
		const reply = await eventually(async () => {
			const task = await withDb(session.userId, (db) =>
				db.get<{ status: string; record: string }>(
					"SELECT status, record FROM pi_tasks WHERE kind = json_quote('app.reply.telegram')",
				),
			);
			return task?.status === "terminal" && task;
		});
		expect(JSON.parse(reply.record)).toMatchObject({
			state: { outcome: { result: { delivery: "not_sent", detail: "rate limited 6 times" } } },
		});
		expect(telegram.calls.filter((call) => call.body.text === "Never through.")).toHaveLength(6);
		const rows = (await audit()).filter((row) => row.key.startsWith("reply:"));
		expect(rows).toHaveLength(6);
		expect(rows.every((row) => row.status === "failed")).toBe(true);
	});

	it("audits the approval request and the edit that closes it", async () => {
		await script(session.userId, [echo("hi"), "Done."]);
		await say("echo hi");
		const message = await asked();
		await webhook(tap(OWNER_TG, message.approve ?? ""));
		await until(() => telegram.sent().includes("Done."));
		const rows = await eventually(async () => {
			const found = (await audit()).filter((row) => row.key.startsWith("approval-"));
			return found.length === 2 && found.every((row) => row.status !== "started") && found;
		});
		expect(rows.map((row) => [row.action, row.status]).sort()).toEqual([
			["telegram_edit", "succeeded"],
			["telegram_send", "succeeded"],
		]);
	});

	it("settles effects a dead instance left started as outcome_unknown on open, but not tool rows", async () => {
		await say("hello");
		await until(() => telegram.sent().length > 0);
		await withDb(session.userId, async (db) => {
			for (const key of ["approval-close:a1", "tool:999"])
				await db.run(
					"INSERT INTO audit (key, action, detail, status, started_at) VALUES (?, 'telegram_edit', 'x', 'started', 1)",
					key,
				);
		});
		await evictDurableObject(owner());
		await runDurableObjectAlarm(owner());

		const rows = await audit();
		expect(rows.find((row) => row.key === "approval-close:a1")?.status).toBe("outcome_unknown");
		expect(rows.find((row) => row.key === "tool:999")?.status).toBe("started");
	});

	it("splits a send_message longer than one Telegram message into chunks", async () => {
		const long = Array.from({ length: 600 }, (_, index) => `word${index}`).join(" ");
		await script(session.userId, [{ tool: "send_message", args: { text: long } }, "Sent the long one."]);
		await say("send me something long");
		await until(() => telegram.sent().includes("Sent the long one."), 25_000);
		const parts = telegram.sent().filter((sent) => sent.includes("word"));
		expect(parts.length).toBeGreaterThan(1);
		expect(parts.every((part) => part.length <= 4096)).toBe(true);
		expect(parts.join(" ").split(/\s+/)).toEqual(long.split(" "));
	}, 30_000);

	it("retries an approval request that Telegram answered with 429 until it reaches the owner", async () => {
		await script(session.userId, [echo("throttled"), "Echoed after the retry."]);
		const busy = {
			status: 429,
			body: { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 0 } },
		};
		telegram.respond("sendMessage", busy, busy);
		await say("echo throttled");
		const message = await asked(3);
		await webhook(tap(OWNER_TG, message.approve ?? ""));
		await until(() => telegram.sent().includes("Echoed after the retry."));
		const tries = (await audit()).filter((row) => row.key.startsWith("approval-message:"));
		expect(tries.map((row) => row.status).sort()).toEqual(["failed", "failed", "succeeded"]);
	});

	it("audits send_message without asking for approval", async () => {
		await script(session.userId, [{ tool: "send_message", args: { text: "Ping." } }, "Sent it."]);
		await say("ping me");
		await until(() => telegram.sent().includes("Sent it."));
		expect(approvalMessages()).toEqual([]);
		expect(await toolAudit()).toMatchObject([{ action: "send_message", status: "succeeded" }]);
	});
});

describe("dev tools", () => {
	it("exist only when the Worker runs on localhost", () => {
		expect(devToolsEnabled({ BETTER_AUTH_URL: "http://localhost:8787" })).toBe(true);
		expect(
			devToolsEnabled({ BETTER_AUTH_URL: "https://pi-durable-personal-agent.example.workers.dev" }),
		).toBe(false);
	});
});
