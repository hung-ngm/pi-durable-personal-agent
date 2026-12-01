import { runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Activity, AuditPage } from "@pi-agent/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listHosts } from "../../src/agent/domains/sandbox";
import { allowHosts, type Host, parseHost } from "../../src/agent/domains/sandbox/hosts";
import { exposePort } from "../../src/agent/domains/sandbox/ports";
import { recordSession } from "../../src/agent/domains/sandbox/sessions";
import { previewDomain } from "../../src/container/preview";
import { TEST_BINDINGS } from "../bindings";
import { withDb } from "../support/agent";
import { ORIGIN, type Session, signIn } from "../support/auth";
import type { UserAgent } from "../worker";

const NOTE = "correct-horse-battery";
const NOTE_NAME = "stable";
const DOMAIN = previewDomain(TEST_BINDINGS.PREVIEW_DOMAIN, TEST_BINDINGS.BETTER_AUTH_URL);
const CURSOR = { error: "expected a before cursor" };

let session: Session;

beforeEach(async () => {
	session = await signIn();
});

afterEach(async () => {
	await env.DB.batch([env.DB.prepare("DELETE FROM telegram_links"), env.DB.prepare('DELETE FROM "user"')]);
});

const owner = () => env.USER_AGENT.getByName(session.userId);

function host(name: string): Host {
	const parsed = parseHost(name);
	if (!parsed.ok) throw new Error(parsed.error);
	return parsed.host;
}

function get(path: string, headers: Record<string, string> = {}): Promise<Response> {
	return SELF.fetch(`${ORIGIN}${path}`, { headers: { Cookie: session.cookie, ...headers } });
}

function del(path: string, origin = ORIGIN): Promise<Response> {
	return SELF.fetch(`${ORIGIN}${path}`, {
		method: "DELETE",
		headers: { Cookie: session.cookie, Origin: origin },
	});
}

describe("activity", () => {
	it("answers 401 without a session", async () => {
		const response = await SELF.fetch(`${ORIGIN}/api/activity`);
		expect(response.status).toBe(401);
	});

	it("refuses a cross-origin host removal and leaves the host approved", async () => {
		const approvedAt = 1_700_000_000_000;
		await withDb(session.userId, (db) => allowHosts(db, [host("example.com")], approvedAt));
		const response = await del("/api/sandbox/hosts/example.com", "https://evil.test");
		expect(response.status).toBe(403);
		expect(await withDb(session.userId, (db) => listHosts(db))).toEqual([
			{ host: "example.com", approvedAt },
		]);
	});

	it("closes a seeded session when the sandbox is stopped, and drops its ports", async () => {
		const open = { id: "open", startedAt: Date.now() - 1_000 };
		await withDb(session.userId, async (db) => {
			await recordSession(db, open, open.startedAt);
			await exposePort(db, open, 8080, Date.now());
		});
		await runInDurableObject(owner(), (instance: UserAgent) => instance.sandboxSession(null));

		const response = await get("/api/activity");
		expect(response.status).toBe(200);
		const body = (await response.json()) as Activity;
		expect(body.sandbox.sessions.find((row) => row.id === open.id)?.endedAt).toEqual(expect.any(Number));
		expect(body.sandbox.ports).toEqual([]);
	});

	it("hides a vault note, a preview token, and a live view url", async () => {
		expect(DOMAIN).not.toBeNull();
		const added = await SELF.fetch(`${ORIGIN}/api/vault/items`, {
			method: "POST",
			headers: { Cookie: session.cookie, Origin: ORIGIN, "Content-Type": "application/json" },
			body: JSON.stringify({
				name: NOTE_NAME,
				label: "Stable",
				origins: [],
				payload: { kind: "note", value: NOTE },
			}),
		});
		expect(added.status).toBe(201);

		const live = { id: "live", startedAt: Date.now() - 1_000 };
		const createdAt = Date.now();
		const token = await withDb(session.userId, async (db) => {
			await recordSession(db, live, live.startedAt);
			const minted = await exposePort(db, live, 8080, createdAt);
			await db.run(
				"INSERT INTO browser_tasks (id, conversation_id, title, status, message, started_at, completed_at) VALUES ('look', 1, 'Look', 'success', ?, ?, ?)",
				NOTE,
				createdAt,
				createdAt,
			);
			await db.run(
				"INSERT INTO audit (key, action, detail, status, outcome, started_at, ended_at) VALUES ('secret', 'act', ?, 'succeeded', ?, ?, ?)",
				`${NOTE} https://${minted}.${DOMAIN}/x`,
				`saw ${NOTE}`,
				createdAt,
				createdAt,
			);
			return minted;
		});
		await runInDurableObject(owner(), (instance: UserAgent) => instance.sandboxSession(live));

		const response = await get("/api/activity");
		expect(response.status).toBe(200);
		const text = await response.text();
		const body = JSON.parse(text) as Activity;
		expect(text).not.toContain(NOTE);
		expect(text).not.toContain(token);
		expect(text).not.toContain("https://live.onkernel.test");
		expect(body.browserTasks.find((task) => task.id === "look")?.message).toContain(`{{vault:${NOTE_NAME}}}`);
		const detail = body.audit.rows.find((row) => row.key === "secret")?.detail ?? "";
		expect(detail).toContain(`<link>.${DOMAIN}`);
		expect(detail).not.toContain(token);
		expect(body.sandbox.ports).toEqual([{ port: 8080, createdAt }]);
	});

	it("removes a stored host and rejects a missing host and a host that does not parse", async () => {
		const missing = await del("/api/sandbox/hosts/missing.example");
		expect(missing.status).toBe(404);

		await withDb(session.userId, (db) => allowHosts(db, [host("example.com")], 1_700_000_000_000));
		const removed = await del("/api/sandbox/hosts/example.com");
		expect(removed.status).toBe(204);
		const again = await del("/api/sandbox/hosts/example.com");
		expect(again.status).toBe(404);

		const parsed = parseHost("localhost");
		if (parsed.ok) throw new Error("localhost should not parse");
		const rejected = await del("/api/sandbox/hosts/localhost");
		expect(rejected.status).toBe(400);
		expect(await rejected.json()).toEqual({ error: parsed.error });
	});

	it("rejects a missing or garbage audit cursor and pages older rows without repeating the head", async () => {
		const count = 80;
		await withDb(session.userId, async (db) => {
			for (let i = 0; i < count; i++) {
				await db.run(
					"INSERT INTO audit (key, action, detail, status, started_at) VALUES (?, 'act', 'd', 'succeeded', ?)",
					String(i).padStart(3, "0"),
					i,
				);
			}
		});
		const newestFirst = Array.from({ length: count }, (_, index) =>
			String(count - 1 - index).padStart(3, "0"),
		);

		const missing = await get("/api/activity/audit");
		expect(missing.status).toBe(400);
		expect(await missing.json()).toEqual(CURSOR);
		const empty = await get("/api/activity/audit?before=");
		expect(empty.status).toBe(400);
		expect(await empty.json()).toEqual(CURSOR);
		const garbage = await get("/api/activity/audit?before=garbage");
		expect(garbage.status).toBe(400);
		expect(await garbage.json()).toEqual(CURSOR);

		const headResponse = await get("/api/activity");
		expect(headResponse.status).toBe(200);
		const head = (await headResponse.json()) as Activity;
		const next = head.audit.next;
		expect(next).not.toBeNull();
		expect(head.audit.rows.map((row) => row.key)).toEqual(newestFirst.slice(0, 50));

		const olderResponse = await get(`/api/activity/audit?${new URLSearchParams({ before: next ?? "" })}`);
		expect(olderResponse.status).toBe(200);
		const older = (await olderResponse.json()) as AuditPage;
		const headKeys = new Set(head.audit.rows.map((row) => row.key));
		expect(older.rows.map((row) => row.key)).toEqual(newestFirst.slice(50));
		expect(older.rows.every((row) => !headKeys.has(row.key))).toBe(true);
	});
});
