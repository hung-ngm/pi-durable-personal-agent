import { runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { vi } from "vitest";
import { TEST_BINDINGS } from "./bindings";
import type { ScriptStep, UserAgent } from "./worker";

export const ORIGIN = TEST_BINDINGS.BETTER_AUTH_URL;

export function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
	return SELF.fetch(`${ORIGIN}${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: ORIGIN, ...headers },
		body: JSON.stringify(body),
	});
}

export function captureEmail() {
	return vi.spyOn(env.EMAIL, "send").mockResolvedValue({ messageId: "test" } as never);
}

async function settled(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 50));
}

export type Session = { cookie: string; userId: string };

export async function signIn(email = TEST_BINDINGS.OWNER_EMAIL): Promise<Session> {
	const sends = captureEmail();
	await post("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
	await settled();
	const message = sends.mock.calls.at(-1)?.[0] as { text?: string } | undefined;
	sends.mockRestore();
	const otp = /\b(\d{6})\b/.exec(message?.text ?? "")?.[1];
	if (otp === undefined) throw new Error("No sign-in code was sent");
	const response = await post("/api/auth/sign-in/email-otp", { email, otp });
	const cookie = response.headers.get("Set-Cookie")?.split(";")[0];
	const { user } = (await response.json()) as { user: { id: string } };
	if (cookie === undefined) throw new Error(`Sign-in failed: ${response.status}`);
	return { cookie, userId: user.id };
}

export async function script(userId: string, responses: ScriptStep[]): Promise<void> {
	await runInDurableObject(env.USER_AGENT.getByName(userId), (instance: UserAgent) =>
		instance.script(responses),
	);
}

type Call = { method: string; body: Record<string, unknown> };
type Reply = { status: number; body: unknown; headers?: Record<string, string> };

export function fakeTelegram() {
	const calls: Call[] = [];
	const overrides = new Map<string, Reply[]>();
	const real = globalThis.fetch;
	const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (url.hostname !== "api.telegram.org") return real(input, init);
		if (url.pathname.startsWith("/file/")) {
			return new Response(new Uint8Array([0xff, 0xd8, 0xff]), { headers: { "Content-Type": "image/jpeg" } });
		}
		const method = url.pathname.split("/").at(-1) ?? "";
		calls.push({ method, body: (await request.json()) as Record<string, unknown> });
		const override = overrides.get(method)?.shift();
		if (override !== undefined) {
			return Response.json(override.body, { status: override.status, headers: override.headers ?? {} });
		}
		const result =
			method === "getMe"
				? { username: "test_bot" }
				: method === "getFile"
					? { file_path: "photos/1.jpg" }
					: true;
		return Response.json({ ok: true, result });
	});
	return {
		calls,
		sent: () => calls.filter((call) => call.method === "sendMessage").map((call) => call.body.text as string),
		respond(method: string, ...replies: Reply[]) {
			overrides.set(method, replies);
		},
		restore: () => spy.mockRestore(),
	};
}

let nextUpdate = 1_000;

export function update(from: number, message: Record<string, unknown>, chat: Record<string, unknown> = {}) {
	nextUpdate += 1;
	return {
		update_id: nextUpdate,
		message: {
			message_id: nextUpdate,
			date: 0,
			from: { id: from, is_bot: false, first_name: "Owner" },
			chat: { id: from, type: "private", ...chat },
			...message,
		},
	};
}

export function webhook(body: unknown, secret: string | null = TEST_BINDINGS.TELEGRAM_WEBHOOK_SECRET) {
	return post(
		"/api/telegram/webhook",
		body,
		secret === null ? {} : { "X-Telegram-Bot-Api-Secret-Token": secret },
	);
}

export async function linkTelegram(session: Session, telegramUserId: number): Promise<void> {
	const response = await post("/api/telegram/link-code", {}, { Cookie: session.cookie });
	const { code } = (await response.json()) as { code: string };
	await webhook(update(telegramUserId, { text: `/start ${code}` }));
}

export async function until<T>(check: () => T | undefined | false, ms = 10_000): Promise<T> {
	const deadline = Date.now() + ms;
	for (;;) {
		const value = check();
		if (value !== undefined && value !== false) return value;
		if (Date.now() > deadline) throw new Error("Timed out");
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}
