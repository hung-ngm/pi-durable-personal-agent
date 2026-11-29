import { evictDurableObject, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Memory } from "../shared/contracts";
import { openDb } from "../src/agent/db";
import { modeOf } from "../src/agent/modes";

import {
	fakeTelegram,
	lastModelView,
	linkTelegram,
	ORIGIN,
	post,
	type Session,
	script,
	signIn,
	telegramTurn,
	until,
	update,
	webhook,
} from "./helpers";
import type { UserAgent } from "./worker";

const OWNER_TG = 8484;
const MINUTE = 60_000;

let telegram: ReturnType<typeof fakeTelegram>;
let session: Session;

beforeAll(async () => {
	telegram = fakeTelegram();
	session = await signIn();
	await linkTelegram(session, OWNER_TG);
	await SELF.fetch(`${ORIGIN}/api/memory/personal-info`, {
		method: "PUT",
		headers: { Cookie: session.cookie, Origin: ORIGIN, "Content-Type": "application/json" },
		body: JSON.stringify({
			firstName: "Ada",
			lastName: null,
			email: null,
			phone: null,
			dateOfBirth: null,
			addressLine1: null,
			addressLine2: null,
			city: null,
			region: null,
			postalCode: null,
			countryCode: null,
		}),
	});
	await post(
		"/api/memory/facts",
		{ text: "Drinks tea." },
		{ Cookie: session.cookie, "Idempotency-Key": "tea" },
	);
	await SELF.fetch(`${ORIGIN}/api/memory/workstreams/tea-order`, {
		method: "PUT",
		headers: {
			Cookie: session.cookie,
			Origin: ORIGIN,
			"Content-Type": "application/json",
			"Idempotency-Key": "tea-order",
		},
		body: JSON.stringify({
			expectedRevision: 0,
			content: {
				title: "Tea order",
				objective: "Reorder tea.",
				status: "active",
				notes: "",
				nextStep: "",
				sources: [],
			},
		}),
	});
});

afterAll(() => telegram.restore());

const owner = () => env.USER_AGENT.getByName(session.userId);

async function profile(): Promise<string[]> {
	const response = await SELF.fetch(`${ORIGIN}/api/memory`, { headers: { Cookie: session.cookie } });
	return ((await response.json()) as Memory).profile.map((fact) => fact.text);
}

describe("conversation modes", () => {
	it("offers a chat turn every memory tool and all three memory sections", async () => {
		await telegramTurn(telegram, session, OWNER_TG, "hello", ["hi"]);
		const view = await lastModelView(session.userId);
		expect(view.tools).toEqual([
			"personal_info_update",
			"profile_save",
			"profile_forget",
			"workstreams_find",
			"workstreams_read",
			"workstreams_save",
			"workstreams_forget",
			"create_routine",
			"list_routines",
			"delete_routine",
			"resume_routine",
			"ask_user",
			"send_message",
			"vault_list",
			"request_vault_setup",
			"web_search",
			"web_fetch",
			"gmail_search",
			"gmail_read_thread",
			"gmail_create_draft",
			"gmail_send",
			"calendar_list_events",
			"calendar_check_availability",
			"calendar_create_event",
			"contacts_search",
			"run_browser",
			"dev_risky_echo",
			"dev_vault_echo",
		]);
		expect(Object.keys(view.sections).sort()).toEqual(["persona", "personal_info", "profile", "workstreams"]);
	});

	it("offers a routine run no memory tool and no workstreams, and refuses its profile_save", async () => {
		const clock = await runInDurableObject(owner(), (instance: UserAgent) => instance.clock());
		await script(session.userId, [
			{
				tool: "create_routine",
				args: {
					title: "Tea",
					instruction: "Remind the owner to drink tea.",
					timing: { kind: "once", at: new Date(clock + MINUTE).toISOString() },
				},
			},
			"Scheduled.",
			{ tool: "profile_save", args: { text: "Routine wrote this." } },
			"Tea time.",
		]);
		await webhook(update(OWNER_TG, { text: "remind me" }));
		await until(() => telegram.sent().includes("Scheduled."));
		await runInDurableObject(owner(), (instance: UserAgent) => instance.travel(MINUTE + 1_000));
		await evictDurableObject(owner());
		await runDurableObjectAlarm(owner());
		await until(() => telegram.sent().includes("Tea time."));

		const view = await lastModelView(session.userId);
		expect(view.tools).toEqual([
			"list_routines",
			"ask_user",
			"send_message",
			"vault_list",
			"request_vault_setup",
			"web_search",
			"web_fetch",
			"gmail_search",
			"gmail_read_thread",
			"gmail_create_draft",
			"gmail_send",
			"calendar_list_events",
			"calendar_check_availability",
			"calendar_create_event",
			"contacts_search",
			"run_browser",
		]);
		expect(Object.keys(view.sections).sort()).toEqual(["persona", "personal_info", "profile", "routine"]);
		const request = await runInDurableObject(owner(), (instance: UserAgent) => instance.lastRequest());
		expect(request).toContain("Tool profile_save is not available");
		expect(await profile()).toEqual(["Drinks tea."]);
	});

	it("backfills the mode of routine and browser conversations made before the table", async () => {
		const modes = await runInDurableObject(
			env.USER_AGENT.getByName("mode-backfill"),
			async (_instance, state) => {
				const sql = state.storage.sql;
				await openDb(state.storage);
				sql.exec("DROP TABLE conversation_modes");
				sql.exec("ALTER TABLE browser_sessions DROP COLUMN vault_filled");
				sql.exec("UPDATE app_schema SET version = 6");
				sql.exec(
					"INSERT INTO routines (id, title, instruction, timing, missed, status, conversation_id, created_at) VALUES ('r', 't', 'i', '{}', 'skip', 'active', 41, 0)",
				);
				sql.exec(
					"INSERT INTO browser_tasks (id, conversation_id, title, status, started_at) VALUES ('b', 42, 't', 'running', 0)",
				);
				const db = await openDb(state.storage);
				return [await modeOf(db, 41 as never), await modeOf(db, 42 as never), await modeOf(db, 43 as never)];
			},
		);
		expect(modes).toEqual(["routine", "browser", "chat"]);
	});

	it("keeps a run in routine mode after its routine is deleted mid-run", async () => {
		const clock = await runInDurableObject(owner(), (instance: UserAgent) => instance.clock());
		await script(session.userId, [
			{
				tool: "create_routine",
				args: {
					title: "Coffee",
					instruction: "Ask the owner about coffee.",
					timing: { kind: "once", at: new Date(clock + MINUTE).toISOString() },
				},
			},
			"Scheduled coffee.",
			{ tool: "ask_user", args: { question: "Coffee now?" } },
			"Coffee is done.",
		]);
		await webhook(update(OWNER_TG, { text: "coffee reminder" }));
		await until(() => telegram.sent().includes("Scheduled coffee."));
		await runInDurableObject(owner(), (instance: UserAgent) => instance.travel(MINUTE + 1_000));
		await runDurableObjectAlarm(owner());
		await until(() => telegram.sent().some((sent) => sent.startsWith("Coffee now?")));
		await runInDurableObject(owner(), (instance: UserAgent) => instance.forgetRoutines());
		await webhook(update(OWNER_TG, { text: "yes" }));
		await until(() => telegram.sent().includes("Coffee is done."));

		const view = await lastModelView(session.userId);
		expect(Object.keys(view.sections).sort()).toEqual(["persona", "personal_info", "profile", "routine"]);
	});
});
