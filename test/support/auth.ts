import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { vi } from "vitest";
import { TEST_BINDINGS } from "../bindings";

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

export function clientIp(): string {
	const [a, b, c] = crypto.randomUUID().split("-");
	return `fd00:${a?.slice(0, 4)}:${b}:${c}::1`;
}

export async function signIn(email = TEST_BINDINGS.OWNER_EMAIL): Promise<Session> {
	const client = { "cf-connecting-ip": clientIp() };
	const sends = captureEmail();
	await post("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" }, client);
	await settled();
	const message = sends.mock.calls.at(-1)?.[0] as { text?: string } | undefined;
	sends.mockRestore();
	const otp = /\b(\d{6})\b/.exec(message?.text ?? "")?.[1];
	if (otp === undefined) throw new Error("No sign-in code was sent");
	const response = await post("/api/auth/sign-in/email-otp", { email, otp }, client);
	const cookie = response.headers.get("Set-Cookie")?.split(";")[0];
	const { user } = (await response.json()) as { user: { id: string } };
	if (cookie === undefined) throw new Error(`Sign-in failed: ${response.status}`);
	return { cookie, userId: user.id };
}
