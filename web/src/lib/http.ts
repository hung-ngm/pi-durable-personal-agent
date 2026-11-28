import type { ApiError } from "../../../shared/contracts";

export type Reply<T> =
	| { ok: true; status: number; body: T | undefined }
	| { ok: false; status: number; error: string | undefined; code: string | undefined };

export async function sendJson<T = unknown>(
	method: "POST" | "PUT" | "DELETE",
	path: string,
	body?: unknown,
	idempotencyKey?: string,
): Promise<Reply<T>> {
	const headers: Record<string, string> = {};
	if (body !== undefined) headers["Content-Type"] = "application/json";
	if (idempotencyKey !== undefined) headers["Idempotency-Key"] = idempotencyKey;
	const response = await fetch(path, {
		method,
		headers,
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	}).catch(() => undefined);
	if (response === undefined) return { ok: false, status: 0, error: "Network error", code: undefined };
	if (response.ok) {
		const parsed: T | undefined = await response.json().catch(() => undefined);
		return { ok: true, status: response.status, body: parsed };
	}
	const parsed: Partial<ApiError> | null = await response.json().catch(() => null);
	return { ok: false, status: response.status, error: parsed?.error, code: parsed?.code };
}
