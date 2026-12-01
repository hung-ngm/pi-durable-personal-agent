import { getAuth, sessionOwner } from "#auth/auth";
import { AUTH_ROUTES, isOwnerEmail } from "#auth/options";
import { previewDomain, previewHost } from "#container/preview";
import { preview, type SandboxOf } from "./preview";
import { dispatch, errorResponse, notFound, type Route } from "./router";
import { accountRoutes } from "./routes/account";
import { activityRoutes } from "./routes/activity";
import { browserRoutes } from "./routes/browser";
import { chatRoutes } from "./routes/chat";
import { memoryRoutes } from "./routes/memory";
import { vaultRoutes } from "./routes/vault";
import { telegramWebhook } from "./telegram-webhook";

const ROUTES: Route[] = [
	...accountRoutes,
	...memoryRoutes,
	...activityRoutes,
	...vaultRoutes,
	...browserRoutes,
	...chatRoutes,
];

function crossOrigin(request: Request, url: URL): boolean {
	const writes = request.method !== "GET" && request.method !== "HEAD";
	const upgrade = request.headers.get("Upgrade")?.toLowerCase() === "websocket";
	return (writes || upgrade) && request.headers.get("Origin") !== url.origin;
}

async function forOwner(request: Request, env: Env): Promise<boolean> {
	const body: unknown = await request
		.clone()
		.json()
		.catch(() => null);
	return typeof body === "object" && body !== null && "email" in body && isOwnerEmail(env, body.email);
}

export async function handle(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
	sandboxOf: SandboxOf,
): Promise<Response> {
	const url = new URL(request.url);
	const host = previewHost(url.hostname, previewDomain(env.PREVIEW_DOMAIN, env.BETTER_AUTH_URL));
	if (host.kind === "preview") return preview(request, env, host.token, sandboxOf);
	if (url.pathname === "/health") return Response.json({ ok: true });
	if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
	if (url.pathname === "/api/telegram/webhook" && request.method === "POST")
		return telegramWebhook(request, env, ctx);
	if (crossOrigin(request, url)) return errorResponse(403, "Forbidden");
	if (url.pathname.startsWith("/api/auth/")) {
		if (!AUTH_ROUTES.has(url.pathname)) return notFound();
		if (url.pathname === "/api/auth/email-otp/send-verification-otp" && !(await forOwner(request, env)))
			return Response.json({ success: true });
		return getAuth(env).handler(request);
	}

	const owner = await sessionOwner(env, request);
	if (owner === null) return errorResponse(401, "Unauthorized");
	return dispatch(ROUTES, { request, env, url, owner, agent: env.USER_AGENT.getByName(owner.userId) });
}
