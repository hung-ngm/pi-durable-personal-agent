export type Reply<T> =
	| { ok: true; status: number; body: T | undefined }
	| { ok: false; status: number; error: string | undefined; code: string | undefined };

export async function sendJson<T = unknown>(
	method: "POST" | "PUT" | "DELETE",
	path: string,
	body?: unknown,
): Promise<Reply<T>> {
	const response = await fetch(path, {
		method,
		...(body === undefined
			? {}
			: { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
	});
	if (response.ok) {
		const parsed: T | undefined = await response.json().catch(() => undefined);
		return { ok: true, status: response.status, body: parsed };
	}
	const parsed: { error?: string; code?: string } | null = await response.json().catch(() => null);
	return { ok: false, status: response.status, error: parsed?.error, code: parsed?.code };
}
