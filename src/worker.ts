import type { ApiError, LinkCode, Me, MemoryResponse } from "../shared/contracts";
import { IMAGE_ID } from "./agent/browser/images";
import type { Inbound } from "./agent/intake";
import type { Parsed } from "./agent/memory/parse";
import { parsePersonalInfo } from "./agent/memory/personal-info";
import { type FactResult, parseFact } from "./agent/memory/profile";
import { parseWorkstreamSave } from "./agent/memory/workstreams";
import { previewDomain, previewHost, previewRequest } from "./agent/sandbox/ports";
import { logTiming } from "./agent/tool-timing";
import type { UserAgent } from "./agent/user-agent";
import { NAME_PATTERN, parseAddVaultItem } from "./agent/vault/parse";
import type { VaultError } from "./agent/vault/types";
import { getAuth, sessionOwner } from "./auth/auth";
import { AUTH_ROUTES, isOwnerEmail, ownerEmail } from "./auth/options";
import { isLinked, issueLinkCode, linkedUser, redeemLinkCode } from "./auth/telegram-link";
import {
	parsePrivateMessage,
	parseTap,
	startCode,
	telegramClient,
	webhookAuthorized,
} from "./channels/telegram";
import { parseEntryQuery } from "./channels/web-socket";
import { googleClient } from "./integrations/google";
import type { Sandbox } from "./sandbox/user-sandbox";

export { DirectoryBackupGateway } from "@cloudflare/sandbox";
export { UserAgent } from "./agent/user-agent";
export { SandboxEgress } from "./sandbox/egress";
export { UserSandbox } from "./sandbox/user-sandbox";

type ErrorStatus = 400 | 401 | 403 | 404 | 405 | 409 | 503;

function errorResponse(status: ErrorStatus, error: string, headers: HeadersInit = {}): Response {
	return Response.json({ error } satisfies ApiError, { status, headers });
}

const notFound = () => errorResponse(404, "Not found");

const VAULT_STATUS: Record<VaultError, ErrorStatus> = { locked: 503, conflict: 409, invalid: 400 };
const noContent = () => new Response(null, { status: 204 });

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

function badRequest(result: Parsed<unknown> & { ok: false }): Response {
	return errorResponse(400, result.error);
}

function idempotencyKey(request: Request): string | null {
	const key = request.headers.get("Idempotency-Key");
	return key !== null && /^[A-Za-z0-9-]{1,64}$/.test(key) ? key : null;
}

const missingKey = () => errorResponse(400, "Idempotency-Key: expected 1 to 64 letters, digits or dashes");

function factResponse(result: FactResult, status: 200 | 201): Response {
	if (result.kind === "saved") return Response.json(result.fact, { status });
	return errorResponse(result.kind === "missing" ? 404 : 409, result.message);
}

type Context = {
	request: Request;
	env: Env;
	url: URL;
	id: string;
	owner: { userId: string; email: string };
	agent: DurableObjectStub<UserAgent>;
};

type Route = { method: string; pattern: URLPattern; handle: (context: Context) => Promise<Response> };

const route = (method: string, pathname: string, handle: Route["handle"]): Route => ({
	method,
	pattern: new URLPattern({ pathname }),
	handle,
});

const withJson =
	(handle: (context: Context, body: Record<string, unknown>) => Promise<Response>): Route["handle"] =>
	async (context) => {
		const body: unknown = await context.request.json().catch(() => null);
		return typeof body === "object" && body !== null && !Array.isArray(body)
			? handle(context, body as Record<string, unknown>)
			: errorResponse(400, "expected a JSON object");
	};

const ID = "([A-Za-z0-9\\-]{1,64})";

const ROUTES: Route[] = [
	route("GET", "/api/me", async ({ env, owner }) =>
		Response.json({ email: owner.email, telegramLinked: await isLinked(env.DB, owner.userId) } satisfies Me),
	),
	route("GET", "/api/google", async ({ env, owner }) =>
		Response.json(await googleClient(env, owner.userId).link()),
	),
	route("POST", "/api/telegram/link-codes", async ({ env, owner }) => {
		const username = await telegramClient(env.TELEGRAM_BOT_TOKEN).username();
		const { code, expiresAt } = await issueLinkCode(env.DB, owner.userId);
		const link: LinkCode = { code, expiresAt, username, url: `https://t.me/${username}?start=${code}` };
		return Response.json(link, { status: 201 });
	}),
	route("GET", "/api/memory", async ({ agent }) => {
		const [memory, routines] = await Promise.all([agent.memory(), agent.routines()]);
		return Response.json({ ...memory, routines } satisfies MemoryResponse);
	}),
	route(
		"PUT",
		"/api/memory/personal-info",
		withJson(async ({ agent }, body) => {
			const info = parsePersonalInfo(body);
			return info.ok ? Response.json(await agent.setPersonalInfo(info.value)) : badRequest(info);
		}),
	),
	route(
		"POST",
		"/api/memory/facts",
		withJson(async ({ request, agent }, body) => {
			const key = idempotencyKey(request);
			if (key === null) return missingKey();
			const text = parseFact(body);
			return text.ok ? factResponse(await agent.addFact(text.value, key), 201) : badRequest(text);
		}),
	),
	route(
		"PUT",
		`/api/memory/facts/:id${ID}`,
		withJson(async ({ agent, id }, body) => {
			const text = parseFact(body);
			return text.ok ? factResponse(await agent.replaceFact(id, text.value), 200) : badRequest(text);
		}),
	),
	route("DELETE", `/api/memory/facts/:id${ID}`, async ({ agent, id }) =>
		(await agent.forgetFact(id)) ? noContent() : notFound(),
	),
	route(
		"PUT",
		"/api/memory/workstreams/:id([a-z0-9\\-]{1,80})",
		withJson(async ({ agent, id }, body) => {
			const input = parseWorkstreamSave({ ...body, id });
			if (!input.ok) return badRequest(input);
			const saved = await agent.saveWorkstream(input.value);
			return saved.ok ? Response.json(saved.record) : errorResponse(409, saved.error);
		}),
	),
	route("DELETE", "/api/memory/workstreams/:id([a-z0-9\\-]{1,80})", async ({ agent, id }) =>
		(await agent.forgetWorkstream(id)) ? noContent() : notFound(),
	),
	route("GET", "/api/vault/items", async ({ agent }) => Response.json(await agent.vaultItems())),
	route(
		"POST",
		"/api/vault/items",
		withJson(async ({ agent }, body) => {
			const input = parseAddVaultItem(body);
			if (!input.ok) return badRequest(input);
			const added = await agent.addVaultItem(input.value);
			if (!added.ok) return errorResponse(VAULT_STATUS[added.code], added.error);
			return Response.json(added.item, { status: added.created ? 201 : 200 });
		}),
	),
	route("DELETE", "/api/vault/items/:id", async ({ agent, id }) =>
		NAME_PATTERN.test(id) && (await agent.deleteVaultItem(id)) ? noContent() : notFound(),
	),
	route("GET", `/api/vault/setups/:id${ID}`, async ({ agent, id }) => {
		const setup = await agent.vaultSetup(id);
		return setup === undefined ? notFound() : Response.json(setup);
	}),
	route("POST", `/api/vault/setups/:id${ID}/dismiss`, async ({ agent, id }) =>
		(await agent.dismissVaultSetup(id)) ? noContent() : notFound(),
	),
	route("POST", "/api/browser/tasks/:id([A-Za-z0-9\\-]{1,100})/live-view", async ({ agent, id }) => {
		const minted = await agent.browserLiveView(id);
		return "url" in minted ? Response.json(minted) : errorResponse(409, minted.error);
	}),
	route("POST", "/api/browser/tasks/:id([A-Za-z0-9\\-]{1,100})/stop", async ({ agent, id }) =>
		(await agent.stopBrowserTask(id)) ? noContent() : notFound(),
	),
	route("GET", "/api/artifacts/:id", ({ env, owner, id }) => artifactImage(env, owner.userId, id)),
	route("GET", "/api/chat/entries", async ({ url, agent }) => {
		const query = parseEntryQuery(url.searchParams);
		if (query === null)
			return errorResponse(
				400,
				"expected order=descending&max=<id>, or order=ascending&min=<id>&max=<id> with min <= max",
			);
		return new Response(await agent.entries(query), { headers: { "Content-Type": "application/json" } });
	}),
	route("GET", "/api/chat", ({ request, agent }) => agent.fetch(request)),
];

async function telegramWebhook(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	if (!webhookAuthorized(request, env.TELEGRAM_WEBHOOK_SECRET)) return errorResponse(401, "Unauthorized");
	const body: unknown = await request.json().catch(() => null);
	const telegram = telegramClient(env.TELEGRAM_BOT_TOKEN);
	const tap = parseTap(body);
	if (tap !== null) {
		const userId = await linkedUser(env.DB, { telegramUserId: tap.userId, chatId: tap.chatId });
		if (userId === null) return new Response(null, { status: 200 });
		const note = await env.USER_AGENT.getByName(userId).receive(userId, {
			id: `telegram:${tap.updateId}`,
			channel: "telegram",
			kind: "decision",
			approvalId: tap.approvalId,
			allow: tap.allow,
		});
		await telegram.answerTap(tap.callbackId, note ?? "");
		return new Response(null, { status: 200 });
	}
	const message = parsePrivateMessage(body);
	if (message === null) return new Response(null, { status: 200 });
	const sender = { telegramUserId: message.userId, chatId: message.chatId };

	const code = startCode(message.text);
	if (code !== null) {
		const userId = await redeemLinkCode(env.DB, code, sender);
		await telegram.channel.send(
			message.chatId,
			userId === null
				? "That link code is wrong or expired. Make a new one in the web app."
				: "Linked. Text me here any time.",
		);
		return new Response(null, { status: 200 });
	}

	const userId = await linkedUser(env.DB, sender);
	if (userId === null) return new Response(null, { status: 200 });

	const images: string[] = [];
	let text = message.text;
	if (message.photoFileId !== undefined) {
		const key = `telegram/${message.updateId}`;
		try {
			const { bytes, contentType } = await telegram.download(message.photoFileId);
			await env.FILES.put(key, bytes, { httpMetadata: { contentType } });
			images.push(key);
		} catch {
			text = `${text} (The photo could not be downloaded.)`.trim();
		}
	}
	const inbound: Inbound = {
		id: `telegram:${message.updateId}`,
		channel: "telegram",
		kind: "message",
		text,
		chatId: message.chatId,
		images,
	};
	await env.USER_AGENT.getByName(userId).receive(userId, inbound);
	ctx.waitUntil(telegram.typing(message.chatId));
	return new Response(null, { status: 200 });
}

async function artifactImage(env: Env, userId: string, id: string): Promise<Response> {
	const image = IMAGE_ID.test(id) ? await env.USER_AGENT.getByName(userId).browserImage(id) : null;
	const object = image === null ? null : await env.FILES.get(image.key);
	if (image === null || object === null) return notFound();
	return new Response(object.body, {
		headers: {
			"Content-Type": image.mediaType,
			"Cache-Control": "private, max-age=86400",
			"Content-Security-Policy": "default-src 'none'",
			"X-Content-Type-Options": "nosniff",
		},
	});
}

async function ownerId(env: Env): Promise<string | null> {
	const email = ownerEmail(env);
	if (email === null) return null;
	const owner = await env.DB.prepare("select id from user where lower(email) = ?")
		.bind(email)
		.first<{ id: string }>();
	return owner?.id ?? null;
}

export type SandboxOf = (ownerId: string) => Pick<Sandbox, "fetch">;

const NO_PREVIEW = "This preview link is not valid or has expired. Ask the agent for a new link.\n";

const NO_ANSWER = "The sandbox did not answer this link. Ask the agent to check that the server runs.\n";

const plain = (status: 404 | 502, text: string) =>
	new Response(text, {
		status,
		headers: { "content-type": "text/plain; charset=utf-8", "referrer-policy": "no-referrer" },
	});

const noPreview = () => plain(404, NO_PREVIEW);

async function preview(request: Request, env: Env, token: string | null, sandboxOf: SandboxOf) {
	if (token === null) return noPreview();
	const begin = performance.now();
	const owner = await ownerId(env);
	const found = performance.now();
	const target = owner === null ? null : await env.USER_AGENT.getByName(owner).previewTarget(token);
	const looked = performance.now();
	const log = (status: number, forwarded = looked) =>
		logTiming({
			event: "sandbox_preview",
			status,
			ownerMs: Math.round(found - begin),
			tokenMs: Math.round(looked - found),
			forwardMs: Math.round(forwarded - looked),
		});
	if (owner === null || target === null) {
		log(404);
		return noPreview();
	}
	const response = await sandboxOf(owner)
		.fetch(previewRequest(request, target.port, target.sessionId))
		.catch(() => plain(502, NO_ANSWER));
	log(response.status, performance.now());
	if (response.webSocket !== null) return response;
	const answer = new Response(response.body, response);
	answer.headers.set("referrer-policy", "no-referrer");
	return answer;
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
	return app(request, env, ctx, url);
}

async function app(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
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
	const matches = ROUTES.filter((candidate) => candidate.pattern.test({ pathname: url.pathname }));
	if (matches.length === 0) return notFound();
	const found = matches.find((candidate) => candidate.method === request.method);
	if (found === undefined)
		return errorResponse(405, `${request.method} is not allowed here`, {
			Allow: matches.map((candidate) => candidate.method).join(", "),
		});
	return found.handle({
		request,
		env,
		url,
		id: found.pattern.exec({ pathname: url.pathname })?.pathname.groups.id ?? "",
		owner,
		agent: env.USER_AGENT.getByName(owner.userId),
	});
}

export default {
	fetch: (request, env, ctx) => handle(request, env, ctx, (owner) => env.USER_SANDBOX.getByName(owner)),
	async scheduled(_controller, env) {
		const owner = await ownerId(env);
		if (owner !== null) await env.USER_AGENT.getByName(owner).runAlarmIfLost();
	},
} satisfies ExportedHandler<Env>;
