import { createExecutionContext, runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deniedHosts } from "../../src/agent/domains/sandbox/egress";
import { exposePort } from "../../src/agent/domains/sandbox/ports";
import { closeSessions, recordSession } from "../../src/agent/domains/sandbox/sessions";
import { sandboxTools } from "../../src/agent/domains/sandbox/tools";
import { previewDomain, previewHost, previewLink } from "../../src/container/preview";
import type { Sandbox, Session as SandboxSession } from "../../src/container/protocol";
import { handle } from "../../src/http/app";
import { lastToolResults, withDb } from "../support/agent";
import { ORIGIN, type Session, signIn } from "../support/auth";
import { fakeTelegram, linkTelegram, telegramTurn } from "../support/telegram";
import type { PreviewAnswer, UserAgent } from "../worker";

const DOMAIN = "preview.test";
const TOKEN = "0123456789abcdef0123456789abcdef01234567";
const HOUR = 60 * 60 * 1000;
const OWNER_TG = 7373;

let telegram: ReturnType<typeof fakeTelegram>;
let session: Session;

beforeEach(async () => {
	telegram = fakeTelegram();
	session = await signIn();
	await linkTelegram(session, OWNER_TG);
});

afterEach(async () => {
	telegram.restore();
	vi.restoreAllMocks();
	await env.DB.batch([env.DB.prepare("DELETE FROM telegram_links"), env.DB.prepare('DELETE FROM "user"')]);
});

const owner = () => env.USER_AGENT.getByName(session.userId);
const clock = () => runInDurableObject(owner(), (instance: UserAgent) => instance.clock());
const travel = (ms: number) => runInDurableObject(owner(), (instance: UserAgent) => instance.travel(ms));

function fakeSandbox() {
	const seen: Request[] = [];
	const sandbox = {
		fetch: async (request: Request) => {
			seen.push(request);
			return new Response("from the sandbox", { headers: { "x-served-by": "sandbox" } });
		},
	};
	return { seen, sandboxOf: () => sandbox };
}

async function link(port: number, sessionId = "s-1"): Promise<string> {
	const now = await clock();
	return withDb(session.userId, async (db) => {
		await recordSession(db, { id: sessionId, startedAt: now }, now);
		return exposePort(db, { id: sessionId, startedAt: now }, port, now);
	});
}

const send = (url: string, init: RequestInit, sandboxOf: () => Pick<Sandbox, "fetch">) =>
	handle(new Request(url, init), env, createExecutionContext(), sandboxOf);

describe("previewHost", () => {
	it.each([
		[`${TOKEN}.${DOMAIN}`, { kind: "preview", token: TOKEN }],
		[`${TOKEN}.${DOMAIN}.`, { kind: "preview", token: TOKEN }],
		[DOMAIN, { kind: "preview", token: null }],
		[`www.${DOMAIN}`, { kind: "preview", token: null }],
		[`${TOKEN.slice(1)}.${DOMAIN}`, { kind: "preview", token: null }],
		[`${TOKEN}a.${DOMAIN}`, { kind: "preview", token: null }],
		[`${TOKEN.toUpperCase()}.${DOMAIN}`, { kind: "preview", token: null }],
		[`a.${TOKEN}.${DOMAIN}`, { kind: "preview", token: null }],
		[`${TOKEN}.evil${DOMAIN}`, { kind: "app" }],
		[`evil${DOMAIN}`, { kind: "app" }],
		["agent.test", { kind: "app" }],
	])("%s", (hostname, expected) => {
		expect(previewHost(hostname, DOMAIN)).toEqual(expected);
	});

	it("calls every hostname the app when previews are off", () => {
		expect(previewHost(`${TOKEN}.${DOMAIN}`, null)).toEqual({ kind: "app" });
	});
});

describe("previewLink", () => {
	it.each([
		["https://agent.test", `https://${TOKEN}.${DOMAIN}/`],
		["http://localhost:8787", `http://${TOKEN}.${DOMAIN}:8787/`],
	])("with the app at %s is %s", (app, expected) => {
		expect(previewLink(TOKEN, DOMAIN, app)).toBe(expected);
	});
});

describe("previewDomain", () => {
	it.each([
		["", "https://agent.test", null],
		["  ", "https://agent.test", null],
		[undefined, "https://agent.test", null],
		["agent.test", "https://agent.test", null],
		["example.com", "https://agent.example.com", null],
		["Preview.Test.", "https://agent.test", DOMAIN],
		["preview.localhost", "http://localhost:8787", "preview.localhost"],
	])("%j with the app at %s is %j", (configured, app, expected) => {
		expect(previewDomain(configured, app)).toBe(expected);
	});
});

describe("a preview hostname", () => {
	it("sends /api/me and /health to the sandbox with the visitor's cookie, never to the app", async () => {
		const token = await link(8000);
		const { seen, sandboxOf } = fakeSandbox();
		for (const path of ["/api/me?x=1", "/health"]) {
			const response = await send(
				`https://${token}.${DOMAIN}${path}`,
				{ headers: { cookie: session.cookie } },
				sandboxOf,
			);
			expect(await response.text()).toBe("from the sandbox");
			expect(response.headers.get("referrer-policy")).toBe("no-referrer");
		}
		expect(
			seen.map((request) => ({
				url: request.url,
				cookie: request.headers.get("cookie"),
				port: request.headers.get("x-sandbox-port"),
				session: request.headers.get("x-sandbox-session"),
			})),
		).toEqual([
			{ url: `http://${token}.${DOMAIN}/api/me?x=1`, cookie: session.cookie, port: "8000", session: "s-1" },
			{ url: `http://${token}.${DOMAIN}/health`, cookie: session.cookie, port: "8000", session: "s-1" },
		]);
	});

	it("ignores the visitor's own x-sandbox-port and x-sandbox-session", async () => {
		const token = await link(8000);
		const { seen, sandboxOf } = fakeSandbox();
		await send(
			`https://${token}.${DOMAIN}/`,
			{ headers: { "x-sandbox-port": "9000", "x-sandbox-session": "s-other" } },
			sandboxOf,
		);
		expect(
			seen.map((request) => [...request.headers].filter(([name]) => name.startsWith("x-sandbox"))),
		).toEqual([
			[
				["x-sandbox-port", "8000"],
				["x-sandbox-session", "s-1"],
			],
		]);
	});

	it("passes a POST from a preview page to its own hostname, and the app refuses it with the preview's Origin", async () => {
		const token = await link(8000);
		const preview = `https://${token}.${DOMAIN}`;
		const { seen, sandboxOf } = fakeSandbox();
		const post = {
			method: "POST",
			headers: { origin: preview, cookie: session.cookie },
			body: "{}",
		} as const;

		expect((await send(`${preview}/api/memory/facts`, post, sandboxOf)).status).toBe(200);
		expect(await seen[0]?.text()).toBe("{}");
		const app = await send(`${ORIGIN}/api/memory/facts`, post, sandboxOf);
		expect(app.status).toBe(403);
		expect(seen).toHaveLength(1);
	});

	it("answers 404 for an unknown token, the bare domain, a closed session and a link 25 hours old", async () => {
		const { seen, sandboxOf } = fakeSandbox();
		const closed = await link(8000, "s-closed");
		await withDb(session.userId, async (db) => closeSessions(db, await clock()));
		const old = await link(8001, "s-old");
		await travel(25 * HOUR);

		for (const host of [
			`${"f".repeat(40)}.${DOMAIN}`,
			DOMAIN,
			`www.${DOMAIN}`,
			`${closed}.${DOMAIN}`,
			`${old}.${DOMAIN}`,
		]) {
			const response = await send(`https://${host}/`, {}, sandboxOf);
			expect(response.status, host).toBe(404);
			expect(await response.text()).toBe(
				"This preview link is not valid or has expired. Ask the agent for a new link.\n",
			);
		}
		expect(seen).toEqual([]);
	});

	it("logs the three parts and the status, and never the token, the path or the query", async () => {
		const token = await link(8000);
		const log = vi.spyOn(console, "log");
		await send(`https://${token}.${DOMAIN}/secret-path?q=secret-query`, {}, fakeSandbox().sandboxOf);
		await send(`https://${"e".repeat(40)}.${DOMAIN}/other-path`, {}, fakeSandbox().sandboxOf);

		const lines = log.mock.calls
			.map(([line]) => String(line))
			.filter((line) => line.includes("sandbox_preview"));
		const events = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
		expect(events.map((event) => Object.keys(event).sort())).toEqual([
			["event", "forwardMs", "ownerMs", "status", "tokenMs"],
			["event", "forwardMs", "ownerMs", "status", "tokenMs"],
		]);
		expect(events.map((event) => event.status)).toEqual([200, 404]);
		for (const line of lines) expect(line).not.toMatch(/eeee|secret|other-path|0123456789abcdef/);
		expect(lines.join("")).not.toContain(token);
	});
});

describe("the app's hostname", () => {
	it("never reaches the sandbox, and /api/me still answers 401 without a cookie", async () => {
		await link(8000);
		const { seen, sandboxOf } = fakeSandbox();
		expect((await send(`${ORIGIN}/api/me`, {}, sandboxOf)).status).toBe(401);
		expect((await send(`${ORIGIN}/health`, {}, sandboxOf)).status).toBe(200);
		expect((await SELF.fetch(`${ORIGIN}/api/me`)).status).toBe(401);
		expect(seen).toEqual([]);
	});
});

describe("sandbox_expose_port", () => {
	const running: SandboxSession = { id: "live-1", startedAt: 1_000 };
	const setSession = (value: SandboxSession | null) =>
		runInDurableObject(owner(), (instance: UserAgent) => instance.sandboxSession(value));
	const answer = (value: PreviewAnswer) =>
		runInDurableObject(owner(), (instance: UserAgent) => instance.previewAnswer(value));
	const previewCalls = () => runInDurableObject(owner(), (instance: UserAgent) => instance.previewCalls());
	const share = async (port: number) => {
		await telegramTurn(telegram, session, OWNER_TG, "share it", [
			{ tool: "sandbox_expose_port", args: { port } },
			"Shared.",
		]);
		return (await lastToolResults(session.userId)).at(-1);
	};
	const LINK = new RegExp(`https://([0-9a-f]{40})\\.${DOMAIN.replace(".", "\\.")}/`);

	it("refuses with no running session and stores nothing", async () => {
		await setSession(null);
		expect(await share(8000)).toEqual({
			name: "sandbox_expose_port",
			isError: true,
			text: "The sandbox is not running, so there is nothing to share. Start the server with sandbox_exec and background true, then share its port.",
		});
		expect(await withDb(session.userId, (db) => db.all("SELECT * FROM sandbox_ports"))).toEqual([]);
	});

	it("returns the same link twice in one session, a new one in a new session, and reports GET /", async () => {
		await setSession(running);
		const first = await share(8000);
		const token = LINK.exec(first?.text ?? "")?.[1];
		expect(first?.text).toBe(
			`Port 8000 is shared at https://${token}.${DOMAIN}/\nGET / on the link answered 200.`,
		);
		expect(await previewCalls()).toEqual([
			{ url: `http://${token}.${DOMAIN}/`, port: "8000", session: "live-1" },
		]);

		expect((await share(8000))?.text).toContain(`https://${token}.${DOMAIN}/`);
		await setSession({ id: "live-2", startedAt: 2_000 });
		const renewed = LINK.exec((await share(8000))?.text ?? "")?.[1];
		expect(renewed).not.toBe(token);
		const rows = await withDb(session.userId, (db) =>
			db.all<{ session_id: string }>("SELECT session_id FROM sandbox_ports"),
		);
		expect(rows).toEqual([{ session_id: "live-2" }]);
	});

	it("says when nothing listens, and when nothing answers within 5 s", async () => {
		await setSession(running);
		await answer({ problem: "unreachable" });
		expect((await share(8001))?.text).toContain(
			"Nothing listens on port 8001 where the link can reach it. Start the server with background true, listening on 0.0.0.0",
		);
		await answer({ hang: true });
		expect((await share(8002))?.text).toContain("Nothing answered GET / on port 8002 within 5 s.");
	}, 30_000);

	it("is offered only when previews are on", async () => {
		const names = (previewDomain: string | null) =>
			sandboxTools({
				sandbox: {} as Sandbox,
				sandboxDenied: deniedHosts(),
				db: {} as never,
				now: () => 0,
				previewDomain,
				appUrl: ORIGIN,
			}).map((entry) => entry.tool.name);
		expect(names(DOMAIN)).toContain("sandbox_expose_port");
		expect(names(null)).not.toContain("sandbox_expose_port");
	});
});
