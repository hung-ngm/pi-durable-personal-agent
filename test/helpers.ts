import { runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Message } from "@earendil-works/pi-ai";
import { vi } from "vitest";
import { type Db, openDb } from "../src/agent/db";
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
	const hangs = new Set<string>();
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
		if (hangs.delete(method)) return new Promise<Response>(() => undefined);
		const override = overrides.get(method)?.shift();
		if (override !== undefined) {
			return Response.json(override.body, { status: override.status, headers: override.headers ?? {} });
		}
		const result =
			method === "getMe"
				? { username: "test_bot" }
				: method === "getFile"
					? { file_path: "photos/1.jpg" }
					: method === "sendMessage"
						? { message_id: calls.length }
						: true;
		return Response.json({ ok: true, result });
	});
	return {
		calls,
		sent: () => calls.filter((call) => call.method === "sendMessage").map((call) => call.body.text as string),
		respond(method: string, ...replies: Reply[]) {
			overrides.set(method, replies);
		},
		hang(method: string) {
			hangs.add(method);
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

export function tap(from: number, data: string) {
	nextUpdate += 1;
	return {
		update_id: nextUpdate,
		callback_query: {
			id: `tap-${nextUpdate}`,
			from: { id: from, is_bot: false, first_name: "Owner" },
			data,
			message: { message_id: 1, chat: { id: from, type: "private" } },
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

export async function eventually<T>(check: () => Promise<T | undefined | false>, ms = 10_000): Promise<T> {
	const deadline = Date.now() + ms;
	for (;;) {
		const value = await check();
		if (value !== undefined && value !== false) return value;
		if (Date.now() > deadline) throw new Error("Timed out");
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

export type ModelView = { sections: Record<string, string>; tools: string[] };

export function modelView(messages: readonly Message[]): ModelView {
	const sections: Record<string, string> = {};
	const tools = new Set<string>();
	for (const message of messages) {
		if (message.role !== "system") continue;
		for (const [key, value] of Object.entries(message.sections ?? {})) {
			if (value === null) delete sections[key];
			else sections[key] = value;
		}
		for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
		for (const tool of message.toolsAdded ?? []) tools.add(tool.name);
	}
	return { sections, tools: [...tools] };
}

export async function lastModelView(userId: string): Promise<ModelView> {
	const messages = await runInDurableObject(env.USER_AGENT.getByName(userId), (instance: UserAgent) =>
		instance.lastRequest(),
	);
	return modelView(JSON.parse(messages) as Message[]);
}

export async function telegramTurn(
	telegram: ReturnType<typeof fakeTelegram>,
	session: Session,
	from: number,
	text: string,
	steps: ScriptStep[],
): Promise<void> {
	await script(session.userId, steps);
	const last = steps.at(-1);
	if (typeof last !== "string") throw new Error("A turn ends with the reply text");
	const before = telegram.sent().filter((sent) => sent === last).length;
	await webhook(update(from, { text }));
	await until(() => telegram.sent().filter((sent) => sent === last).length > before);
}

export function withDb<T>(userId: string, use: (db: Db) => Promise<T>): Promise<T> {
	return runInDurableObject(env.USER_AGENT.getByName(userId), async (_instance, state) =>
		use(await openDb(state.storage)),
	);
}

export type ToolResult = { name: string; text: string; isError: boolean };

export async function lastToolResults(userId: string): Promise<ToolResult[]> {
	const messages = await runInDurableObject(env.USER_AGENT.getByName(userId), (instance: UserAgent) =>
		instance.lastRequest(),
	);
	return (JSON.parse(messages) as Message[]).flatMap((message) =>
		message.role === "toolResult"
			? [
					{
						name: message.toolName,
						text: message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
						isError: message.isError,
					},
				]
			: [],
	);
}

export type FakeCall = { url: URL; method: string; headers: Headers; text: string; json: unknown };

export function fakeHost(
	hostnames: string | string[],
	respond: (call: FakeCall) => Response | Promise<Response>,
) {
	const hosts = new Set([hostnames].flat());
	const calls: FakeCall[] = [];
	const previous = globalThis.fetch;
	globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (!hosts.has(url.hostname)) return previous(input, init);
		const text = await request.text();
		let json: unknown;
		try {
			json = JSON.parse(text);
		} catch {
			json = undefined;
		}
		const call = { url, method: request.method, headers: request.headers, text, json };
		calls.push(call);
		return respond(call);
	};
	return {
		calls,
		restore: () => {
			globalThis.fetch = previous;
		},
	};
}
