import { evictDurableObject, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { compile, obj, str } from "@earendil-works/pi-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditPage } from "../../src/agent/core/effects";
import { UNTRUSTED_LIMIT } from "../../src/agent/core/untrusted";
import type { Approval } from "../../src/agent/domains/approvals/approvals";
import { GOOGLE_SCOPES } from "../../src/auth/options";
import { googleClient } from "../../src/integrations/google";
import { lastToolResults, script, withDb } from "../support/agent";
import { ORIGIN, type Session, signIn } from "../support/auth";
import { type FakeCall, fakeHost } from "../support/hosts";
import { fakeTelegram, linkTelegram, tap, telegramTurn, update, webhook } from "../support/telegram";
import { until } from "../support/wait";
import type { ScriptStep, UserAgent } from "../worker";

const GOOGLE_HOSTS = [
	"oauth2.googleapis.com",
	"gmail.googleapis.com",
	"www.googleapis.com",
	"people.googleapis.com",
];
const PROFILE_URL = "https://gmail.googleapis.com/gmail/v1/users/me/profile";
const OWNER_TG = 7171;
const Profile = compile(obj({ emailAddress: str() }, { open: true }));

const base64url = (value: unknown) =>
	btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const idToken = base64url({ alg: "RS256" }).concat(
	".",
	base64url({ sub: "google-1", email: "owner.mail@gmail.com", email_verified: true, name: "Owner" }),
	".sig",
);

type Route = (call: FakeCall) => Response | undefined;

let google: ReturnType<typeof fakeHost>;
let telegram: ReturnType<typeof fakeTelegram>;
let routes: Route[];
let issued: number;
let session: Session;

function tokenEndpoint(call: FakeCall): Response | undefined {
	if (call.url.hostname !== "oauth2.googleapis.com") return undefined;
	issued += 1;
	return Response.json({
		access_token: `access-${issued}`,
		refresh_token: "refresh-1",
		expires_in: 3600,
		id_token: idToken,
		scope: "openid email profile",
		token_type: "Bearer",
	});
}

beforeEach(async () => {
	telegram = fakeTelegram();
	issued = 0;
	routes = [];
	google = fakeHost(GOOGLE_HOSTS, (call) => {
		for (const route of [...routes, tokenEndpoint]) {
			const response = route(call);
			if (response !== undefined) return response;
		}
		return Response.json({ error: { code: 404 } }, { status: 404 });
	});
	session = await signIn();
	await linkTelegram(session, OWNER_TG);
});

afterEach(async () => {
	google.restore();
	telegram.restore();
	await env.DB.batch([
		env.DB.prepare("DELETE FROM telegram_links"),
		env.DB.prepare("DELETE FROM account"),
		env.DB.prepare('DELETE FROM "user"'),
	]);
});

const cookies = (response: Response) => response.headers.getSetCookie().map((cookie) => cookie.split(";")[0]);

async function linkGoogle(): Promise<Response> {
	const started = await SELF.fetch(`${ORIGIN}/api/auth/link-social`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: session.cookie },
		body: JSON.stringify({ provider: "google", callbackURL: "/settings" }),
	});
	const { url } = (await started.json()) as { url: string };
	const state = new URL(url).searchParams.get("state") ?? "";
	return SELF.fetch(`${ORIGIN}/api/auth/callback/google?code=code-1&state=${encodeURIComponent(state)}`, {
		headers: { Cookie: [session.cookie, ...cookies(started)].join("; ") },
		redirect: "manual",
	});
}

const owner = () => env.USER_AGENT.getByName(session.userId);
const callFromObject = (url: string) =>
	runInDurableObject(owner(), () => googleClient(env, session.userId).call(url, Profile));

describe("Google link", () => {
	it("gets a token inside the Durable Object with no session", async () => {
		routes.push((call) =>
			call.url.href === PROFILE_URL ? Response.json({ emailAddress: "owner.mail@gmail.com" }) : undefined,
		);
		const linked = await linkGoogle();
		expect(linked.status).toBe(302);
		expect(linked.headers.get("Location")).toBe("/settings");

		const result = await callFromObject(PROFILE_URL);

		expect(result).toEqual({ ok: true, value: { emailAddress: "owner.mail@gmail.com" } });
		const profileCall = google.calls.find((call) => call.url.href === PROFILE_URL);
		expect(profileCall?.headers.get("Authorization")).toBe("Bearer access-1");
	});

	it("refreshes an expired token once and repeats the call", async () => {
		routes.push((call) =>
			call.url.href === PROFILE_URL
				? call.headers.get("Authorization") === "Bearer access-1"
					? Response.json({ error: { code: 401 } }, { status: 401 })
					: Response.json({ emailAddress: "owner.mail@gmail.com" })
				: undefined,
		);
		await linkGoogle();

		const result = await callFromObject(PROFILE_URL);

		expect(result).toEqual({ ok: true, value: { emailAddress: "owner.mail@gmail.com" } });
		const grants = google.calls
			.filter((call) => call.url.hostname === "oauth2.googleapis.com")
			.map((call) => new URLSearchParams(call.text).get("grant_type"));
		expect(grants).toEqual(["authorization_code", "refresh_token"]);
		expect(google.calls.filter((call) => call.url.href === PROFILE_URL)).toHaveLength(2);
	});

	it("refreshes once for ten parallel calls that all get a 401", async () => {
		routes.push((call) =>
			call.url.href === PROFILE_URL
				? call.headers.get("Authorization") === "Bearer access-1"
					? Response.json({ error: { code: 401 } }, { status: 401 })
					: Response.json({ emailAddress: "owner.mail@gmail.com" })
				: undefined,
		);
		await linkGoogle();

		const results = await runInDurableObject(owner(), () => {
			const client = googleClient(env, session.userId);
			return Promise.all(Array.from({ length: 10 }, () => client.call(PROFILE_URL, Profile)));
		});

		expect(results.every((result) => result.ok)).toBe(true);
		const grants = google.calls
			.filter((call) => call.url.hostname === "oauth2.googleapis.com")
			.map((call) => new URLSearchParams(call.text).get("grant_type"));
		expect(grants).toEqual(["authorization_code", "refresh_token"]);
	});

	it("asks to try again, not to link again, when the refresh gets a 503", async () => {
		await linkGoogle();
		routes.push((call) =>
			call.url.href === PROFILE_URL
				? Response.json({ error: { code: 401 } }, { status: 401 })
				: call.url.hostname === "oauth2.googleapis.com"
					? Response.json({ error: "backend_error" }, { status: 503 })
					: undefined,
		);

		const result = await callFromObject(PROFILE_URL);

		expect(result).toMatchObject({ ok: false, error: "failed" });
	});

	it("asks to link again when Google says the refresh token is revoked", async () => {
		await linkGoogle();
		routes.push((call) =>
			call.url.href === PROFILE_URL
				? Response.json({ error: { code: 401 } }, { status: 401 })
				: call.url.hostname === "oauth2.googleapis.com"
					? Response.json({ error: "invalid_grant" }, { status: 400 })
					: undefined,
		);

		const result = await callFromObject(PROFILE_URL);

		expect(result).toMatchObject({ ok: false, error: "relink" });
	});

	it("keeps Google's error message on a failed call", async () => {
		routes.push((call) =>
			call.url.href === PROFILE_URL
				? Response.json(
						{ error: { code: 403, message: "Gmail API has not been used in project 1 before" } },
						{ status: 403 },
					)
				: undefined,
		);
		await linkGoogle();

		const result = await callFromObject(PROFILE_URL);

		expect(result).toEqual({
			ok: false,
			error: "failed",
			status: 403,
			detail: "HTTP 403: Gmail API has not been used in project 1 before",
		});
	});

	it("shows the API to the owner without any token and refuses a request without the session", async () => {
		expect((await SELF.fetch(`${ORIGIN}/api/google`)).status).toBe(401);
		const before = await SELF.fetch(`${ORIGIN}/api/google`, { headers: { Cookie: session.cookie } });
		expect(await before.json()).toEqual({ status: "unlinked" });

		await linkGoogle();
		const after = await SELF.fetch(`${ORIGIN}/api/google`, { headers: { Cookie: session.cookie } });
		const text = await after.text();
		expect(JSON.parse(text)).toEqual({
			status: "linked",
			accountId: expect.any(String),
			email: "owner.mail@gmail.com",
			missingScopes: GOOGLE_SCOPES,
		});
		expect(text).not.toMatch(/access-|refresh-|code-1/);
	});

	it("keeps social sign-in closed", async () => {
		const response = await SELF.fetch(`${ORIGIN}/api/auth/sign-in/social`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: ORIGIN },
			body: JSON.stringify({ provider: "google" }),
		});
		expect(response.status).toBe(404);
	});
});

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const encode = (value: string) =>
	btoa(String.fromCharCode(...new TextEncoder().encode(value)))
		.replaceAll("+", "-")
		.replaceAll("/", "_");

const message = (id: string, body: string) => ({
	id,
	threadId: "thread-1",
	labelIds: ["INBOX"],
	snippet: body.slice(0, 40),
	payload: {
		mimeType: "multipart/mixed",
		headers: [
			{ name: "From", value: "Alice <alice@example.com>" },
			{ name: "To", value: "owner.mail@gmail.com" },
			{ name: "Subject", value: "Invoice" },
			{ name: "Date", value: "Tue, 24 Nov 2026 09:00:00 +0000" },
			{ name: "Message-ID", value: `<${id}@example.com>` },
		],
		parts: [
			{ mimeType: "text/plain", body: { data: encode(body) } },
			{ mimeType: "application/pdf", filename: "invoice.pdf", body: { attachmentId: "att-1", size: 10 } },
		],
	},
});

function googleApi(call: FakeCall): Response | undefined {
	const path = `${call.url.origin}${call.url.pathname}`;
	if (path === `${GMAIL}/messages`) return Response.json({ messages: [{ id: "m1" }, { id: "m2" }] });
	if (path.startsWith(`${GMAIL}/messages/`))
		return Response.json(message(call.url.pathname.split("/").at(-1) ?? "", "Hi"));
	if (path === `${GMAIL}/threads/thread-1`)
		return Response.json({
			id: "thread-1",
			messages: [message("m1", "Pay with card 4111 1111 1111 1111 please.")],
		});
	if (path === "https://www.googleapis.com/calendar/v3/calendars/primary/events")
		return Response.json({
			items: [
				{ id: "e1", status: "confirmed", summary: "Standup", start: { dateTime: "2026-11-26T09:00:00Z" } },
			],
		});
	if (path === "https://www.googleapis.com/calendar/v3/freeBusy")
		return Response.json({
			calendars: { primary: { busy: [{ start: "2026-11-26T09:00:00Z", end: "2026-11-26T09:30:00Z" }] } },
		});
	if (path === "https://people.googleapis.com/v1/people:searchContacts")
		return Response.json({
			results:
				call.url.searchParams.get("query") === ""
					? []
					: [
							{
								person: {
									names: [{ displayName: "Alice" }],
									emailAddresses: [{ value: "alice@example.com" }],
								},
							},
						],
		});
	return undefined;
}

const RANGE = { timeMin: "2026-11-26T00:00:00Z", timeMax: "2026-11-27T00:00:00Z" };

const READS: ScriptStep[] = [
	{ tool: "gmail_search", args: { query: "from:alice" } },
	{ tool: "gmail_read_thread", args: { threadId: "thread-1" } },
	{ tool: "calendar_list_events", args: RANGE },
	{ tool: "calendar_check_availability", args: RANGE },
	{ tool: "contacts_search", args: { query: "alice" } },
];

const turn = (steps: ScriptStep[]) =>
	telegramTurn(telegram, session, OWNER_TG, "check google", [...steps, "Done."]);

describe("Google read tools", () => {
	it("run with no approval and no audit row", async () => {
		routes.push(googleApi);
		await linkGoogle();
		await turn(READS);

		const results = await lastToolResults(session.userId);
		expect(results.map((result) => [result.name, result.isError])).toEqual(
			READS.map((step) => [typeof step === "object" && "tool" in step ? step.tool : "", false]),
		);
		expect(results.find((result) => result.name === "contacts_search")?.text).toContain("alice@example.com");
		expect(results.find((result) => result.name === "calendar_list_events")?.text).toContain("Standup");
		const contactSearches = google.calls.filter((call) => call.url.hostname === "people.googleapis.com");
		expect(contactSearches.map((call) => call.url.searchParams.get("query"))).toEqual(["alice"]);
		const approvals = await withDb(session.userId, (db) => db.all<Approval>("SELECT id FROM approvals"));
		expect(approvals).toEqual([]);
		const rows = await withDb(session.userId, async (db) => (await auditPage(db, undefined, 100)).rows);
		expect(rows.filter((row) => row.key.startsWith("tool:"))).toEqual([]);
	});

	it("shows an email body to the model redacted and inside untrusted tags", async () => {
		routes.push(googleApi);
		await linkGoogle();
		await turn([{ tool: "gmail_read_thread", args: { threadId: "thread-1" } }]);

		const [result] = await lastToolResults(session.userId);
		expect(result?.text).toMatch(/^<untrusted source="gmail">\n[\s\S]*<\/untrusted>$/);
		expect(result?.text).toContain("Pay with card [payment number redacted] please.");
		expect(result?.text).toContain('"invoice.pdf"');
		expect(result?.text).not.toContain("4111");
	});

	it("caps a long thread at the untrusted limit and says it was cut", async () => {
		routes.push((call) =>
			call.url.pathname.endsWith("/threads/thread-1")
				? Response.json({
						id: "thread-1",
						messages: Array.from({ length: 20 }, (_, i) => message(`m${i}`, "x".repeat(12_000))),
					})
				: undefined,
		);
		await linkGoogle();
		await turn([{ tool: "gmail_read_thread", args: { threadId: "thread-1" } }]);

		const [result] = await lastToolResults(session.userId);
		expect(result?.text).toContain(`[cut at ${UNTRUSTED_LIMIT} characters]`);
		expect(result?.text.length).toBeLessThan(UNTRUSTED_LIMIT + 200);
	});

	it("warms up contacts and searches again only when the first search is empty", async () => {
		let warmed = false;
		routes.push((call) => {
			if (call.url.hostname !== "people.googleapis.com") return undefined;
			const query = call.url.searchParams.get("query");
			if (query === "") warmed = true;
			const bob = { person: { names: [{ displayName: "Bob" }] } };
			return Response.json({ results: warmed && query !== "" ? [bob] : [] });
		});
		await linkGoogle();
		await turn([{ tool: "contacts_search", args: { query: "bob" } }]);

		const [result] = await lastToolResults(session.userId);
		expect(result).toMatchObject({ isError: false, text: expect.stringContaining("Bob") });
		const searches = google.calls.filter((call) => call.url.hostname === "people.googleapis.com");
		expect(searches.map((call) => call.url.searchParams.get("query"))).toEqual(["bob", "", "bob"]);
	});

	it("rejects a message list with an empty id without fetching it", async () => {
		routes.push((call) =>
			call.url.pathname.endsWith("/messages") ? Response.json({ messages: [{ id: "" }] }) : undefined,
		);
		await linkGoogle();
		await turn([{ tool: "gmail_search", args: { query: "from:alice" } }]);

		const [result] = await lastToolResults(session.userId);
		expect(result).toMatchObject({ isError: true, text: expect.stringContaining("unexpected response") });
		expect(google.calls.filter((call) => call.url.pathname.includes("/messages/"))).toEqual([]);
	});

	it("gives the model the settings link after two 401 responses", async () => {
		routes.push((call) =>
			call.url.hostname === "gmail.googleapis.com"
				? Response.json({ error: { code: 401 } }, { status: 401 })
				: undefined,
		);
		await linkGoogle();
		await turn([{ tool: "gmail_search", args: { query: "from:alice" } }]);

		const [result] = await lastToolResults(session.userId);
		expect(result).toMatchObject({ isError: true, text: expect.stringContaining(`${ORIGIN}/settings`) });
		expect(result?.text).toContain("linked again");
	});

	it("gives the model the settings link when Google is not linked", async () => {
		await turn([{ tool: "calendar_list_events", args: RANGE }]);

		const [result] = await lastToolResults(session.userId);
		expect(result).toMatchObject({ isError: true, text: expect.stringContaining(`${ORIGIN}/settings`) });
		expect(google.calls).toEqual([]);
	});
});

const EMAIL = {
	to: ["friend@example.com"],
	cc: ["boss@example.com"],
	subject: "Lunch on Friday",
	body: "Are you free for lunch on Friday?\nNoon works for me.",
};
const EVENT = {
	summary: "Dentist",
	start: "2026-11-27T09:00:00+07:00",
	end: "2026-11-27T10:00:00+07:00",
	timezone: "Asia/Ho_Chi_Minh",
};
const EVENTS = "https://www.googleapis.com/calendar/v3/calendars/primary/events";

type Buttons = { inline_keyboard: { text: string; callback_data: string }[][] };

function approvalMessages() {
	return telegram.calls
		.filter(
			(call) => call.method === "sendMessage" && String(call.body.text).startsWith("Approve this action?"),
		)
		.map((call) => ({
			text: String(call.body.text),
			buttons: (call.body.reply_markup as Buttons | undefined)?.inline_keyboard[0],
		}));
}

const asked = () => until(() => approvalMessages()[0]);

async function decide(allow: boolean): Promise<void> {
	const message = await asked();
	await webhook(tap(OWNER_TG, message.buttons?.[allow ? 0 : 1]?.callback_data ?? ""));
}

const approvalRows = () =>
	withDb(session.userId, (db) => db.all<Approval>("SELECT id, status, tool, arguments FROM approvals"));
const toolAudit = async () =>
	(await withDb(session.userId, async (db) => (await auditPage(db, undefined, 100)).rows)).filter((row) =>
		row.key.startsWith("tool:"),
	);

function writes(call: FakeCall): Response | undefined {
	if (call.method !== "POST") return undefined;
	const path = `${call.url.origin}${call.url.pathname}`;
	if (path === `${GMAIL}/messages/send`) return Response.json({ id: "sent-1", threadId: "thread-9" });
	if (path === `${GMAIL}/drafts`)
		return Response.json({ id: "draft-1", message: { id: "m-9", threadId: "thread-9" } });
	return undefined;
}

const gmailWrites = (path: string) =>
	google.calls.filter((call) => call.method === "POST" && call.url.pathname.endsWith(path));

function rfc822(call: FakeCall | undefined): { headers: string[]; body: string } {
	const json = call?.json as { raw?: string; message?: { raw?: string } } | undefined;
	const raw = (json?.raw ?? json?.message?.raw ?? "").replaceAll("-", "+").replaceAll("_", "/");
	const bytes = Uint8Array.from(atob(raw), (char) => char.charCodeAt(0));
	const [head = "", ...rest] = new TextDecoder().decode(bytes).split("\r\n\r\n");
	return { headers: head.split("\r\n"), body: rest.join("\r\n\r\n") };
}

async function ask(steps: ScriptStep[], text = "do it"): Promise<void> {
	await script(session.userId, steps);
	await webhook(update(OWNER_TG, { text }));
}

describe("Google write tools", () => {
	beforeEach(async () => {
		routes.push(writes);
		await linkGoogle();
	});

	it("sends an email only after approval, exactly as the card showed it", async () => {
		await ask([{ tool: "gmail_send", args: EMAIL }, "Sent."]);
		const message = await asked();
		expect(gmailWrites("/messages/send")).toEqual([]);
		expect(message.buttons?.map((button) => button.text)).toEqual(["Approve", "Deny"]);
		const [approval] = await approvalRows();

		await decide(true);
		await until(() => telegram.sent().includes("Sent."));

		const sends = gmailWrites("/messages/send");
		expect(sends).toHaveLength(1);
		const { headers, body } = rfc822(sends[0]);
		expect(JSON.parse(approval?.arguments ?? "{}")).toEqual(EMAIL);
		expect(headers).toContain(`To: ${EMAIL.to.join(", ")}`);
		expect(headers).toContain(`Cc: ${EMAIL.cc.join(", ")}`);
		expect(headers).toContain(`Subject: ${EMAIL.subject}`);
		expect(headers.find((line) => line.startsWith("Message-ID:"))).toMatch(
			/^Message-ID: <pda-[0-9a-f-]{36}@example\.com>$/,
		);
		expect(body).toBe(EMAIL.body);
		expect(await toolAudit()).toMatchObject([{ action: "gmail_send", status: "succeeded" }]);
	});

	it("never sends a denied email and writes a blocked row", async () => {
		await ask([{ tool: "gmail_send", args: EMAIL }, "Not sent."]);
		await decide(false);
		await until(() => telegram.sent().includes("Not sent."));

		expect(gmailWrites("/messages/send")).toEqual([]);
		expect(await toolAudit()).toMatchObject([{ action: "gmail_send", status: "blocked" }]);
	});

	it("saves a draft with no approval and one audit row", async () => {
		await turn([{ tool: "gmail_create_draft", args: EMAIL }]);

		expect(await approvalRows()).toEqual([]);
		expect(gmailWrites("/drafts")).toHaveLength(1);
		expect(await toolAudit()).toMatchObject([{ action: "gmail_create_draft", status: "succeeded" }]);
		const [result] = await lastToolResults(session.userId);
		expect(JSON.parse(result?.text ?? "{}")).toEqual({
			draftId: "draft-1",
			messageId: "m-9",
			threadId: "thread-9",
		});
	});

	it("keeps a line break in the subject from adding a header", async () => {
		await turn([{ tool: "gmail_create_draft", args: { ...EMAIL, subject: "Hi\r\nBcc: x@example.com" } }]);

		const { headers } = rfc822(gmailWrites("/drafts")[0]);
		expect(headers.filter((line) => line.startsWith("Bcc:"))).toEqual([]);
		expect(headers).toContain("Subject: Hi Bcc: x@example.com");
	});

	it("returns the existing event when the insert gets a 409", async () => {
		routes.unshift((call) => {
			const path = `${call.url.origin}${call.url.pathname}`;
			if (call.method === "POST" && path === EVENTS)
				return Response.json({ error: { code: 409 } }, { status: 409 });
			if (call.method === "GET" && path.startsWith(`${EVENTS}/`))
				return Response.json({ id: path.split("/").at(-1), status: "confirmed", summary: "Dentist" });
			return undefined;
		});
		await ask([{ tool: "calendar_create_event", args: EVENT }, "Booked."]);
		await decide(true);
		await until(() => telegram.sent().includes("Booked."));

		const [insert, fetched] = google.calls.filter((call) =>
			call.url.pathname.includes("/calendars/primary/events"),
		);
		const id = (insert?.json as { id?: string } | undefined)?.id;
		expect(id).toMatch(/^[0-9a-f]{32}$/);
		expect(insert?.url.searchParams.get("sendUpdates")).toBe("none");
		expect(fetched?.url.pathname.endsWith(`/events/${id}`)).toBe(true);
		const [result] = await lastToolResults(session.userId);
		expect(result?.isError).toBe(false);
		expect(JSON.parse(result?.text ?? "{}")).toMatchObject({ id, summary: "Dentist" });
	});

	it("links a long email to the web card and shows no buttons on Telegram", async () => {
		await ask([{ tool: "gmail_send", args: { ...EMAIL, body: "x".repeat(5000) } }, "Long one."]);
		const message = await asked();

		expect(message.buttons).toBeUndefined();
		expect(message.text).toContain("(cut short)");
		expect(message.text).toContain(`decide on the web: ${ORIGIN}`);
		expect(gmailWrites("/messages/send")).toEqual([]);
	}, 20_000);

	it("pauses a routine's send and leaves the main chat free", async () => {
		const clock = await runInDurableObject(owner(), (instance: UserAgent) => instance.clock());
		await ask(
			[
				{
					tool: "create_routine",
					args: {
						title: "Weekly note",
						instruction: "Email my friend.",
						timing: { kind: "once", at: new Date(clock + 60_000).toISOString() },
					} as never,
				},
				"Scheduled.",
				{ tool: "gmail_send", args: EMAIL },
				"Main chat is free.",
				"Routine done.",
			],
			"schedule it",
		);
		await until(() => telegram.sent().includes("Scheduled."));
		await runInDurableObject(owner(), (instance: UserAgent) => instance.travel(61_000));
		await evictDurableObject(owner());
		await runDurableObjectAlarm(owner());
		await asked();

		await webhook(update(OWNER_TG, { text: "are you there?" }));
		await until(() => telegram.sent().includes("Main chat is free."));
		expect((await approvalRows()).map((row) => row.status)).toEqual(["pending"]);
		expect(gmailWrites("/messages/send")).toEqual([]);

		await decide(false);
		await until(() => telegram.sent().includes("Routine done."));
	});
});
