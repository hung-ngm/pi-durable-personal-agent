import { runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Message } from "@earendil-works/pi-ai";
import { vi } from "vitest";
import { type Db, openDb } from "../src/agent/core/db";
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

export async function script(userId: string, responses: ScriptStep[]): Promise<void> {
	await runInDurableObject(env.USER_AGENT.getByName(userId), (instance: UserAgent) =>
		instance.script(responses),
	);
}

type Call = { method: string; body: Record<string, unknown> };
type Reply = { status: number; body: unknown; headers?: Record<string, string> };

async function callBody(request: Request): Promise<Record<string, unknown>> {
	if (!request.headers.get("Content-Type")?.startsWith("multipart/form-data"))
		return (await request.json()) as Record<string, unknown>;
	const form = await request.formData();
	return Object.fromEntries(
		[...form.entries()].map(([name, value]) => [
			name,
			typeof value === "string" ? value : { type: value.type, size: value.size },
		]),
	);
}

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
		calls.push({ method, body: await callBody(request) });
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
	const response = await post("/api/telegram/link-codes", {}, { Cookie: session.cookie });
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

export type FakeCall = {
	url: URL;
	method: string;
	headers: Headers;
	text: string;
	json: unknown;
	redirect: string;
};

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
		const call = {
			url,
			method: request.method,
			headers: request.headers,
			text,
			json,
			redirect: request.redirect,
		};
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

export async function storedText(userId: string): Promise<string> {
	return runInDurableObject(env.USER_AGENT.getByName(userId), (_instance, state) => {
		const decoder = new TextDecoder();
		const tables = state.storage.sql
			.exec<{ name: string }>(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND name <> 'vault_items'",
			)
			.toArray();
		return tables
			.flatMap(({ name }) => state.storage.sql.exec(`SELECT * FROM "${name}"`).toArray())
			.map((row) =>
				Object.values(row)
					.map((value) => (value instanceof ArrayBuffer ? decoder.decode(value) : String(value)))
					.join("\t"),
			)
			.join("\n");
	});
}

export async function modelRequests(userId: string): Promise<Message[][]> {
	const requests = await runInDurableObject(env.USER_AGENT.getByName(userId), (instance: UserAgent) =>
		instance.requests(),
	);
	return requests.map((request) => JSON.parse(request) as Message[]);
}

export type FakeBrowser = {
	id: string;
	profileId: string;
	writer: boolean;
	deleted: boolean;
	retained?: boolean;
};

export const PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

export type ComputerCall = { sessionId: string; op: string; body: Record<string, unknown> };

export function fakeKernel() {
	const profiles = new Map<string, string>();
	const browsers = new Map<string, FakeBrowser>();
	const scripts: { sessionId: string; code: string }[] = [];
	const computer: ComputerCall[] = [];
	let clipboard = "";
	let run: (code: string) => unknown = () => ({ value: 1, url: "https://example.com/" });
	let created = 0;
	let screenshotStatus = 200;
	const json = (body: unknown, status = 200) =>
		Response.json(body, { status, headers: { "x-has-more": "false" } });
	const view = (browser: FakeBrowser) => ({
		session_id: browser.id,
		profile: { id: browser.profileId },
		profile_save_changes: browser.writer,
		deleted_at: browser.deleted ? "2026-11-27T00:00:00Z" : null,
		cdp_ws_url: "",
		created_at: "2026-11-27T00:00:00Z",
	});
	const host = fakeHost("api.onkernel.com", ({ url, method, json: body }) => {
		const parts = url.pathname.split("/").filter(Boolean);
		const input = (body ?? {}) as Record<string, unknown>;
		if (parts[0] === "profiles") {
			if (method === "POST") {
				const name = String(input.name);
				profiles.set(name, `profile-${profiles.size + 1}`);
				return json({ id: profiles.get(name), name });
			}
			const id = profiles.get(parts[1] ?? "");
			return id === undefined ? json({ message: "not found" }, 404) : json({ id, name: parts[1] });
		}
		if (parts[0] !== "browsers") return json({ message: "unknown" }, 404);
		if (parts.length === 1 && method === "POST") {
			created += 1;
			const profile = input.profile as { id: string; save_changes: boolean };
			const browser = {
				id: `kb${created}`,
				profileId: profile.id,
				writer: profile.save_changes,
				deleted: false,
			};
			browsers.set(browser.id, browser);
			return json(view(browser));
		}
		if (parts.length === 1 && method === "GET")
			return json([...browsers.values()].filter((browser) => !browser.deleted).map(view));
		const browser = browsers.get(parts[1] ?? "");
		if (browser?.retained === true && parts.length === 2 && method === "GET") return json(view(browser));
		if (browser === undefined || browser.deleted) return json({ message: "not found" }, 404);
		if (parts[2] === "playwright") {
			scripts.push({ sessionId: browser.id, code: String(input.code) });
			return json({ success: true, result: run(String(input.code)) });
		}
		if (parts[2] === "computer") {
			const op = parts.slice(3).join("/");
			computer.push({ sessionId: browser.id, op, body: input });
			if (op === "screenshot" && screenshotStatus !== 200)
				return json({ message: "screenshot failed" }, screenshotStatus);
			if (op === "screenshot")
				return new Response(
					Uint8Array.from(atob(PNG_BASE64), (char) => char.charCodeAt(0)),
					{
						headers: { "Content-Type": "image/png" },
					},
				);
			if (op === "clipboard/read") return json({ text: clipboard });
			if (op === "clipboard/write") clipboard = String(input.text);
			if (op === "get_mouse_position") return json({ x: 12, y: 34 });
			return new Response(null, { status: 204 });
		}
		if (parts[2] === "live_view")
			return json({ url: `https://live.onkernel.test/${browser.id}?token=secret`, scope: "control" });
		if (method === "DELETE") {
			browser.deleted = true;
			return new Response(null, { status: 204 });
		}
		return json(view(browser));
	});
	return {
		...host,
		browsers,
		scripts,
		computer,
		active: () => [...browsers.values()].filter((browser) => !browser.deleted),
		onExecute(handler: (code: string) => unknown) {
			run = handler;
		},
		failScreenshots(status: number) {
			screenshotStatus = status;
		},
	};
}
