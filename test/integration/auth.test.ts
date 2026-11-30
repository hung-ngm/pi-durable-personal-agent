import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { isOwnerEmail } from "../../src/auth/options";
import worker from "../../src/worker";
import { captureEmail, clientIp, ORIGIN, post, signIn } from "../support/auth";

describe("sign-in", () => {
	it("signs the owner in with the emailed code", async () => {
		const session = await signIn();
		const me = await SELF.fetch(`${ORIGIN}/api/me`, { headers: { Cookie: session.cookie } });
		expect(await me.json()).toEqual({ email: "owner@example.com", telegramLinked: false });
	});

	it("sends no email and creates no user or verification row for any other address", async () => {
		const verifications = () =>
			env.DB.prepare("select count(*) as n from verification")
				.first<{ n: number }>()
				.then((row) => row?.n);
		const before = await verifications();
		const email = captureEmail();
		const response = await post("/api/auth/email-otp/send-verification-otp", {
			email: "stranger@example.com",
			type: "sign-in",
		});
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(response.status).toBe(200);
		expect(email).not.toHaveBeenCalled();
		expect(await verifications()).toBe(before);
		email.mockRestore();

		const guess = await post("/api/auth/sign-in/email-otp", { email: "stranger@example.com", otp: "000000" });
		expect(guess.ok).toBe(false);
		const users = await env.DB.prepare("select count(*) as n from user where email = ?")
			.bind("stranger@example.com")
			.first<{ n: number }>();
		expect(users?.n).toBe(0);
	});

	it("sends at most three codes a minute to one client, counted in D1", async () => {
		const client = { "cf-connecting-ip": clientIp() };
		const email = captureEmail();
		const statuses: number[] = [];
		for (let i = 0; i < 4; i++)
			statuses.push(
				(
					await post(
						"/api/auth/email-otp/send-verification-otp",
						{ email: "owner@example.com", type: "sign-in" },
						client,
					)
				).status,
			);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(statuses).toEqual([200, 200, 200, 429]);
		expect(email).toHaveBeenCalledTimes(3);
		email.mockRestore();
		const rows = await env.DB.prepare(`select count from "rateLimit" where key like ?`)
			.bind("%/email-otp/send-verification-otp")
			.all<{ count: number }>();
		expect(rows.results.map((row) => row.count)).toContain(3);
	});

	it("fails closed when OWNER_EMAIL is unset", async () => {
		const unset = { ...env, OWNER_EMAIL: undefined } as unknown as Env;
		expect(isOwnerEmail(unset, "owner@example.com")).toBe(false);
		await expect(worker.scheduled({} as ScheduledController, unset)).resolves.toBeUndefined();
	});

	it("refuses requests without a session", async () => {
		expect((await SELF.fetch(`${ORIGIN}/api/me`)).status).toBe(401);
		expect((await post("/api/telegram/link-codes", {})).status).toBe(401);
	});

	it("serves only the sign-in routes of Better Auth", async () => {
		const response = await post("/api/auth/sign-up/email", {
			email: "owner@example.com",
			password: "x".repeat(12),
		});
		expect(response.status).toBe(404);
	});
});

it("refuses every write and socket upgrade from another origin or none", async () => {
	const session = await signIn();
	const requests: [string, string][] = [
		["POST", "/api/auth/email-otp/send-verification-otp"],
		["POST", "/api/telegram/link-codes"],
		["PUT", "/api/memory/personal-info"],
		["POST", "/api/memory/facts"],
		["PUT", "/api/memory/facts/abc"],
		["DELETE", "/api/memory/facts/abc"],
		["PUT", "/api/memory/workstreams/garden"],
		["DELETE", "/api/memory/workstreams/garden"],
		["POST", "/api/vault/items"],
		["DELETE", "/api/vault/items/github"],
		["POST", "/api/vault/setups/abc/dismiss"],
		["POST", "/api/browser/tasks/abc/live-view"],
		["POST", "/api/browser/tasks/abc/stop"],
		["DELETE", "/api/nowhere"],
		["GET", "/api/chat"],
	];
	for (const [method, path] of requests)
		for (const origin of [{}, { Origin: "https://evil.test" }]) {
			const response = await SELF.fetch(`${ORIGIN}${path}`, {
				method,
				headers: { Cookie: session.cookie, Upgrade: path === "/api/chat" ? "websocket" : "", ...origin },
				...(method === "GET" ? {} : { body: "{}" }),
			});
			expect([method, path, origin, response.status]).toEqual([method, path, origin, 403]);
		}
	const read = await SELF.fetch(`${ORIGIN}/api/memory`, { headers: { Cookie: session.cookie } });
	expect(read.status).toBe(200);
});

it("answers every error as JSON, and a wrong method with 405 and Allow", async () => {
	const session = await signIn();
	const call = (method: string, path: string, headers: Record<string, string> = {}) =>
		SELF.fetch(`${ORIGIN}${path}`, {
			method,
			headers: { Cookie: session.cookie, Origin: ORIGIN, ...headers },
		});
	const wrong = await call("GET", "/api/memory/facts");
	expect([wrong.status, wrong.headers.get("Allow"), await wrong.json()]).toEqual([
		405,
		"POST",
		{ error: "GET is not allowed here" },
	]);
	const facts = await call("PATCH", "/api/memory/facts/abc");
	expect([facts.status, facts.headers.get("Allow")]).toEqual([405, "PUT, DELETE"]);
	for (const [method, path, status, error] of [
		["POST", "/api/memory/profile", 404, "Not found"],
		["POST", "/api/telegram/link-code", 404, "Not found"],
		["GET", "/api/vault", 404, "Not found"],
		["POST", "/api/browser/stop", 404, "Not found"],
		["GET", "/api/vault/setups/missing", 404, "Not found"],
	] as const) {
		const response = await call(method, path);
		expect([method, path, response.status, await response.json()]).toEqual([method, path, status, { error }]);
	}
	const anonymous = await SELF.fetch(`${ORIGIN}/api/me`);
	expect(await anonymous.json()).toEqual({ error: "Unauthorized" });
	const foreign = await call("POST", "/api/memory/facts", { Origin: "https://evil.test" });
	expect(await foreign.json()).toEqual({ error: "Forbidden" });
});

it("answers 400 for a body that is not a JSON object, before any field check", async () => {
	const session = await signIn();
	const send = (method: string, path: string, body: string) =>
		SELF.fetch(`${ORIGIN}${path}`, {
			method,
			headers: {
				Cookie: session.cookie,
				Origin: ORIGIN,
				"Content-Type": "application/json",
				"Idempotency-Key": "k",
			},
			body,
		});
	for (const [method, path] of [
		["PUT", "/api/memory/personal-info"],
		["POST", "/api/memory/facts"],
		["PUT", "/api/memory/facts/abc"],
		["PUT", "/api/memory/workstreams/garden"],
		["POST", "/api/vault/items"],
	] as const)
		for (const body of ["{not json", "[]", '"text"', ""]) {
			const response = await send(method, path, body);
			expect([method, path, body, response.status, await response.json()]).toEqual([
				method,
				path,
				body,
				400,
				{ error: "expected a JSON object" },
			]);
		}
	const field = await send("POST", "/api/memory/facts", "{}");
	expect(field.status).toBe(400);
	expect(await field.json()).not.toEqual({ error: "expected a JSON object" });
});

it("answers /health", async () => {
	const response = await SELF.fetch("https://agent.test/health");
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ ok: true });
});
