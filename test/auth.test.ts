import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { captureEmail, ORIGIN, post, signIn } from "./helpers";

describe("sign-in", () => {
	it("signs the owner in with the emailed code", async () => {
		const session = await signIn();
		const me = await SELF.fetch(`${ORIGIN}/api/me`, { headers: { Cookie: session.cookie } });
		expect(await me.json()).toEqual({ email: "owner@example.com", telegramLinked: false });
	});

	it("sends no email and creates no user for any other address", async () => {
		const email = captureEmail();
		const response = await post("/api/auth/email-otp/send-verification-otp", {
			email: "stranger@example.com",
			type: "sign-in",
		});
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(response.status).toBe(200);
		expect(email).not.toHaveBeenCalled();
		email.mockRestore();

		const guess = await post("/api/auth/sign-in/email-otp", { email: "stranger@example.com", otp: "000000" });
		expect(guess.ok).toBe(false);
		const users = await env.DB.prepare("select count(*) as n from user where email = ?")
			.bind("stranger@example.com")
			.first<{ n: number }>();
		expect(users?.n).toBe(0);
	});

	it("refuses requests without a session", async () => {
		expect((await SELF.fetch(`${ORIGIN}/api/me`)).status).toBe(401);
		expect((await post("/api/telegram/link-code", {})).status).toBe(401);
	});

	it("serves only the sign-in routes of Better Auth", async () => {
		const response = await post("/api/auth/sign-up/email", {
			email: "owner@example.com",
			password: "x".repeat(12),
		});
		expect(response.status).toBe(404);
	});
});

it("answers /health", async () => {
	const response = await SELF.fetch("https://agent.test/health");
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ ok: true });
});
