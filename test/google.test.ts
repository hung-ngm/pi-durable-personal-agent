import { runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Approval } from "../src/agent/approvals/approvals";
import { auditRows } from "../src/agent/audit";
import { GOOGLE_SCOPES } from "../src/auth/options";
import { googleClient } from "../src/integrations/google";
import {
	type FakeCall,
	fakeHost,
	fakeTelegram,
	lastToolResults,
	linkTelegram,
	ORIGIN,
	type Session,
	signIn,
	telegramTurn,
	withDb,
} from "./helpers";
import type { ScriptStep } from "./worker";

const GOOGLE_HOSTS = [
	"oauth2.googleapis.com",
	"gmail.googleapis.com",
	"www.googleapis.com",
	"people.googleapis.com",
];
const PROFILE_URL = "https://gmail.googleapis.com/gmail/v1/users/me/profile";
const OWNER_TG = 7171;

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
	runInDurableObject(owner(), () => googleClient(env, session.userId).call(url));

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
		expect(contactSearches.map((call) => call.url.searchParams.get("query"))).toEqual(["", "alice"]);
		const approvals = await withDb(session.userId, (db) => db.all<Approval>("SELECT id FROM approvals"));
		expect(approvals).toEqual([]);
		const rows = await withDb(session.userId, (db) => auditRows(db));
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
