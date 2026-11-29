import type { ApiError } from "../../../shared/contracts";

type Method = "POST" | "PUT" | "DELETE";

export type Failure = { ok: false; status: number; error: string; code: string | undefined };

export type Reply<T> = { ok: true; status: number; body: T } | Failure;

export type ActionReply = { ok: true; status: number } | Failure;

export type OnReply = (reply: ActionReply) => void | Promise<void>;

async function request(
	method: Method,
	path: string,
	body: unknown,
	idempotencyKey: string | undefined,
): Promise<Response | Failure> {
	const headers: Record<string, string> = {};
	if (body !== undefined) headers["Content-Type"] = "application/json";
	if (idempotencyKey !== undefined) headers["Idempotency-Key"] = idempotencyKey;
	const response = await fetch(path, {
		method,
		headers,
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	}).catch(() => undefined);
	if (response === undefined) return { ok: false, status: 0, error: "Network error", code: undefined };
	if (response.ok) return response;
	const parsed: Partial<ApiError> | null = await response.json().catch(() => null);
	return {
		ok: false,
		status: response.status,
		error: parsed?.error ?? `Request failed (${response.status}).`,
		code: parsed?.code,
	};
}

export async function sendJson<T>(
	method: Method,
	path: string,
	body?: unknown,
	idempotencyKey?: string,
): Promise<Reply<T>> {
	const response = await request(method, path, body, idempotencyKey);
	if (!(response instanceof Response)) return response;
	const parsed: T | undefined = await response.json().catch(() => undefined);
	return parsed === undefined
		? { ok: false, status: response.status, error: `Unreadable reply (${response.status}).`, code: undefined }
		: { ok: true, status: response.status, body: parsed };
}

export async function sendAction(
	method: Method,
	path: string,
	body?: unknown,
	idempotencyKey?: string,
): Promise<ActionReply> {
	const response = await request(method, path, body, idempotencyKey);
	return response instanceof Response ? { ok: true, status: response.status } : response;
}
