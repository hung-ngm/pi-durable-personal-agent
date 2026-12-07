import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	listHosts,
	listSessions,
	openPorts,
	reconcileSessions,
	removeHost,
} from "../../src/agent/domains/sandbox";
import { DENIED_HEADER } from "../../src/agent/domains/sandbox/egress";
import { allowHosts, type Host, parseHost } from "../../src/agent/domains/sandbox/hosts";
import { exposePort, LINK_MS } from "../../src/agent/domains/sandbox/ports";
import { recordSession } from "../../src/agent/domains/sandbox/sessions";
import { lastModelView, withDb } from "../support/agent";
import { type Session, signIn } from "../support/auth";
import { fakeHost } from "../support/hosts";
import { fakeTelegram, linkTelegram, telegramTurn } from "../support/telegram";
import type { ScriptStep, UserAgent } from "../worker";

const OWNER_TG = 7575;

let telegram: ReturnType<typeof fakeTelegram>;
let origin: ReturnType<typeof fakeHost>;
let session: Session;

beforeEach(async () => {
	origin = fakeHost(["example.com", "pypi.org"], () => new Response("ok"));
	telegram = fakeTelegram();
	session = await signIn();
	await linkTelegram(session, OWNER_TG);
});

afterEach(async () => {
	telegram.restore();
	origin.restore();
	await env.DB.batch([env.DB.prepare("DELETE FROM telegram_links"), env.DB.prepare('DELETE FROM "user"')]);
});

const owner = () => env.USER_AGENT.getByName(session.userId);
const turn = (steps: ScriptStep[]) =>
	telegramTurn(telegram, session, OWNER_TG, "run it", [...steps, "Done."]);

function host(name: string): Host {
	const parsed = parseHost(name);
	if (!parsed.ok) throw new Error(parsed.error);
	return parsed.host;
}

const egress = (url: string) =>
	runInDurableObject(owner(), async (instance: UserAgent) => {
		const response = await instance.egress(new Request(url));
		return { status: response.status, denied: response.headers.get(DENIED_HEADER) };
	});

describe("sandbox hosts", () => {
	it("lists approved hosts, and removeHost drops one from egress and from the prompt", async () => {
		const approvedAt = 1_700_000_000_000;
		await withDb(session.userId, (db) => allowHosts(db, [host("example.com"), host("pypi.org")], approvedAt));
		expect(await withDb(session.userId, (db) => listHosts(db))).toEqual([
			{ host: "example.com", approvedAt },
			{ host: "pypi.org", approvedAt },
		]);

		expect(await egress("https://example.com/")).toMatchObject({ status: 200 });
		expect(origin.calls.map((call) => call.url.href)).toEqual(["https://example.com/"]);

		expect(await withDb(session.userId, (db) => removeHost(db, host("example.com")))).toBe(true);

		const seen = origin.calls.length;
		expect(await egress("https://example.com/")).toEqual({ status: 403, denied: "host" });
		expect(origin.calls).toHaveLength(seen);

		expect(await egress("https://pypi.org/")).toMatchObject({ status: 200 });
		expect(origin.calls.map((call) => call.url.href)).toEqual(["https://example.com/", "https://pypi.org/"]);

		await turn([]);
		const sandbox = (await lastModelView(session.userId)).sections.sandbox;
		expect(sandbox).toContain("Approved: pypi.org.");
		expect(sandbox).not.toContain("example.com");

		expect(await withDb(session.userId, (db) => removeHost(db, host("example.com")))).toBe(false);
	});
});

describe("sandbox sessions", () => {
	it("closes the open session when nothing is live, and a second call changes nothing", async () => {
		const now = 4_000_000_000_000;
		const open = { id: "open", startedAt: now - 50 };
		const ended = { id: "ended", startedAt: now - 100 };
		await withDb(session.userId, async (db) => {
			await recordSession(db, ended, ended.startedAt);
			await recordSession(db, open, open.startedAt);
			await exposePort(db, open, 8080, open.startedAt);
		});

		await withDb(session.userId, (db) => reconcileSessions(db, null, now));
		const closed = [
			{ id: "open", startedAt: open.startedAt, endedAt: now },
			{ id: "ended", startedAt: ended.startedAt, endedAt: open.startedAt },
		];
		expect(await withDb(session.userId, (db) => listSessions(db, 10))).toEqual(closed);
		expect(await withDb(session.userId, (db) => openPorts(db, now))).toEqual([]);

		await withDb(session.userId, (db) => reconcileSessions(db, null, now + 1000));
		expect(await withDb(session.userId, (db) => listSessions(db, 10))).toEqual(closed);
		expect(await withDb(session.userId, (db) => openPorts(db, now))).toEqual([]);
	});

	it("reopens the live session after a stale read closed it", async () => {
		const now = 7_000_000_000_000;
		const live = { id: "live", startedAt: now - 500 };
		await withDb(session.userId, async (db) => {
			await recordSession(db, live, live.startedAt);
			await reconcileSessions(db, null, now);
			await reconcileSessions(db, live, now + 1);
		});

		expect(await withDb(session.userId, (db) => listSessions(db, 10))).toEqual([
			{ id: "live", startedAt: live.startedAt, endedAt: null },
		]);
	});

	it("lists a port newer than LINK_MS on an open session and omits an older one", async () => {
		const now = 5_000_000_000_000;
		const open = { id: "open", startedAt: now - 10 };
		const ended = { id: "ended", startedAt: now - 20 };
		const fresh = now - LINK_MS + 1;
		await withDb(session.userId, async (db) => {
			await recordSession(db, ended, ended.startedAt);
			await recordSession(db, open, open.startedAt);
			await exposePort(db, ended, 3000, now);
			await exposePort(db, open, 1000, now - LINK_MS - 1);
			await exposePort(db, open, 1500, now - LINK_MS);
			await exposePort(db, open, 2000, fresh);
		});

		expect(await withDb(session.userId, (db) => openPorts(db, now))).toEqual([
			{ port: 2000, createdAt: fresh },
		]);
	});

	it("keeps the live session open and closes the previous one", async () => {
		const now = 6_000_000_000_000;
		const previous = { id: "previous", startedAt: now - 5_000 };
		const live = { id: "live", startedAt: now - 500 };
		await withDb(session.userId, async (db) => {
			await recordSession(db, previous, previous.startedAt);
			await exposePort(db, previous, 4000, now);
			await exposePort(db, live, 5000, now);
			await reconcileSessions(db, live, now);
		});

		expect(await withDb(session.userId, (db) => listSessions(db, 10))).toEqual([
			{ id: "live", startedAt: live.startedAt, endedAt: null },
			{ id: "previous", startedAt: previous.startedAt, endedAt: now },
		]);
		expect(await withDb(session.userId, (db) => openPorts(db, now))).toEqual([
			{ port: 5000, createdAt: now },
		]);
	});
});
