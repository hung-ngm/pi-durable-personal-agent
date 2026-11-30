import { vi } from "vitest";
import { TEST_BINDINGS } from "../bindings";
import type { ScriptStep } from "../worker";
import { script } from "./agent";
import { post, type Session } from "./auth";
import { until } from "./wait";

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
