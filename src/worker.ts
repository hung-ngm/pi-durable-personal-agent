export { UserAgent } from "./agent/user-agent";
export { Sandbox } from "./sandbox/sandbox-do";

/** S2 stand-in for sign-in: one owner, proved by a cookie that holds DEV_OWNER_TOKEN. S3 replaces it with Better Auth. */
const OWNER_ID = "owner";
const COOKIE = "dev_owner";

function sameSecret(a: string, b: string): boolean {
	const encoder = new TextEncoder();
	const left = encoder.encode(a);
	const right = encoder.encode(b);
	return left.byteLength === right.byteLength && crypto.subtle.timingSafeEqual(left, right);
}

function isOwner(request: Request, env: Env): boolean {
	if (!env.DEV_OWNER_TOKEN) return false;
	const cookie = request.headers.get("Cookie") ?? "";
	const value = cookie
		.split(";")
		.map((part) => part.trim())
		.find((part) => part.startsWith(`${COOKIE}=`))
		?.slice(COOKIE.length + 1);
	return value !== undefined && sameSecret(decodeURIComponent(value), env.DEV_OWNER_TOKEN);
}

async function devSession(request: Request, env: Env): Promise<Response> {
	const body = (await request.json().catch(() => null)) as { token?: unknown } | null;
	const token = typeof body?.token === "string" ? body.token : "";
	if (!env.DEV_OWNER_TOKEN || !sameSecret(token, env.DEV_OWNER_TOKEN)) {
		return new Response("Unauthorized", { status: 401 });
	}
	const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
	return new Response(null, {
		status: 204,
		headers: {
			"Set-Cookie": `${COOKIE}=${encodeURIComponent(token)}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=2592000${secure}`,
		},
	});
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		if (url.pathname === "/health") return Response.json({ ok: true });
		if (url.pathname === "/api/dev-session" && request.method === "POST") return devSession(request, env);
		if (url.pathname === "/api/chat") {
			if (!isOwner(request, env)) return new Response("Unauthorized", { status: 401 });
			const origin = request.headers.get("Origin");
			if (origin !== null && origin !== url.origin) return new Response("Forbidden", { status: 403 });
			return env.USER_AGENT.getByName(OWNER_ID).fetch(request);
		}
		return new Response("Not found", { status: 404 });
	},
	async scheduled() {},
} satisfies ExportedHandler<Env>;
