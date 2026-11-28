import type { Me } from "../shared/contracts";
import { IMAGE_ID } from "./agent/browser/images";
import type { Inbound } from "./agent/intake";
import type { Parsed } from "./agent/memory/parse";
import { parsePersonalInfo } from "./agent/memory/personal-info";
import { parseFact } from "./agent/memory/profile";
import { parseWorkstreamForget, parseWorkstreamSave } from "./agent/memory/workstreams";
import type { UserAgent } from "./agent/user-agent";
import { NAME_PATTERN, parseAddVaultItem } from "./agent/vault/parse";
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

export { UserAgent } from "./agent/user-agent";
export { Sandbox } from "./sandbox/sandbox-do";

const unauthorized = () => new Response("Unauthorized", { status: 401 });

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

const OPERATION_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
	const value: unknown = await request.json().catch(() => null);
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function badRequest(result: Parsed<unknown> & { ok: false }): Response {
	return Response.json({ error: result.error }, { status: 400 });
}

async function writeMemory(
	request: Request,
	path: string,
	agent: DurableObjectStub<UserAgent>,
): Promise<Response> {
	const method = request.method;
	if (path === "/api/memory/personal-info" && method === "PUT") {
		const info = parsePersonalInfo(await readJsonObject(request));
		return info.ok ? Response.json(await agent.setPersonalInfo(info.value)) : badRequest(info);
	}
	const factId = /^\/api\/memory\/profile\/([A-Za-z0-9-]{1,64})$/.exec(path)?.[1];
	if (factId !== undefined && method === "DELETE")
		return (await agent.forgetFact(factId))
			? Response.json({ forgotten: true })
			: new Response("Not found", { status: 404 });
	if ((path === "/api/memory/profile" && method === "POST") || (factId !== undefined && method === "PUT")) {
		const text = parseFact(await readJsonObject(request));
		if (!text.ok) return badRequest(text);
		const result =
			factId === undefined ? await agent.addFact(text.value) : await agent.replaceFact(factId, text.value);
		if (result.kind === "saved") return Response.json(result.fact);
		return Response.json({ error: result.message }, { status: result.kind === "missing" ? 404 : 409 });
	}
	const workstream = /^\/api\/memory\/workstreams\/([a-z0-9-]{1,80})$/.exec(path)?.[1];
	if (workstream !== undefined && (method === "PUT" || method === "DELETE")) {
		const { operationId, ...fields } = await readJsonObject(request);
		if (typeof operationId !== "string" || !OPERATION_ID_PATTERN.test(operationId))
			return Response.json(
				{ error: "operationId: expected 1 to 64 letters, digits or dashes" },
				{ status: 400 },
			);
		if (method === "PUT") {
			const input = parseWorkstreamSave({ ...fields, id: workstream });
			if (!input.ok) return badRequest(input);
			const saved = await agent.saveWorkstream(input.value, operationId);
			return saved.ok ? Response.json(saved.record) : Response.json({ error: saved.error }, { status: 409 });
		}
		const input = parseWorkstreamForget({ ...fields, id: workstream });
		if (!input.ok) return badRequest(input);
		const forgotten = await agent.forgetWorkstream(input.value, operationId);
		return forgotten.ok
			? Response.json({ forgotten: true })
			: Response.json({ error: forgotten.error }, { status: 409 });
	}
	return new Response("Not found", { status: 404 });
}

async function vault(request: Request, path: string, agent: DurableObjectStub<UserAgent>): Promise<Response> {
	const method = request.method;
	if (path === "/api/vault" && method === "GET") return Response.json(await agent.vaultItems());
	if (path === "/api/vault/items" && method === "POST") {
		const input = parseAddVaultItem(await readJsonObject(request));
		if (!input.ok) return badRequest(input);
		const added = await agent.addVaultItem(input.value);
		if (!added.ok) return Response.json({ error: added.error }, { status: added.status });
		return Response.json(added.item, { status: added.created ? 201 : 200 });
	}
	const [, setupId, dismiss] = /^\/api\/vault\/setups\/([A-Za-z0-9-]{1,64})(\/dismiss)?$/.exec(path) ?? [];
	if (setupId !== undefined && dismiss === undefined && method === "GET") {
		const setup = await agent.vaultSetup(setupId);
		return setup === undefined ? new Response("Not found", { status: 404 }) : Response.json(setup);
	}
	if (setupId !== undefined && dismiss !== undefined && method === "POST")
		return new Response(null, { status: (await agent.dismissVaultSetup(setupId)) ? 204 : 404 });
	const name = /^\/api\/vault\/items\/([^/]+)$/.exec(path)?.[1];
	if (name !== undefined && NAME_PATTERN.test(name) && method === "DELETE")
		return (await agent.deleteVaultItem(name))
			? new Response(null, { status: 204 })
			: new Response("Not found", { status: 404 });
	return new Response("Not found", { status: 404 });
}

const TASK_ID_PATTERN = /^[A-Za-z0-9-]{1,100}$/;

async function browser(
	request: Request,
	path: string,
	agent: DurableObjectStub<UserAgent>,
): Promise<Response> {
	if (request.method !== "POST") return new Response("Not found", { status: 404 });
	const { taskId } = await readJsonObject(request);
	if (typeof taskId !== "string" || !TASK_ID_PATTERN.test(taskId))
		return Response.json({ error: "taskId: expected a browser task id" }, { status: 400 });
	if (path === "/api/browser/live-view") {
		const minted = await agent.browserLiveView(taskId);
		return "url" in minted ? Response.json(minted) : Response.json(minted, { status: 409 });
	}
	if (path === "/api/browser/stop")
		return new Response(null, { status: (await agent.stopBrowserTask(taskId)) ? 204 : 404 });
	return new Response("Not found", { status: 404 });
}

async function telegramWebhook(request: Request, env: Env): Promise<Response> {
	if (!webhookAuthorized(request, env.TELEGRAM_WEBHOOK_SECRET)) return unauthorized();
	const body: unknown = await request.json().catch(() => null);
	const telegram = telegramClient(env.TELEGRAM_BOT_TOKEN);
	const tap = parseTap(body);
	if (tap !== null) {
		const userId = await linkedUser(env.DB, { telegramUserId: tap.userId, chatId: tap.chatId });
		if (userId === null) return new Response(null, { status: 200 });
		const note = await env.USER_AGENT.getByName(userId).receive(
			{ kind: "owner", userId, via: "telegram" },
			{
				id: `telegram:${tap.updateId}`,
				channel: "telegram",
				kind: "decision",
				approvalId: tap.approvalId,
				allow: tap.allow,
			},
		);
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
	if (message.photoFileId !== undefined) {
		const key = `telegram/${message.updateId}`;
		const { bytes, contentType } = await telegram.download(message.photoFileId);
		await env.FILES.put(key, bytes, { httpMetadata: { contentType } });
		images.push(key);
	}
	const inbound: Inbound = {
		id: `telegram:${message.updateId}`,
		channel: "telegram",
		kind: "message",
		text: message.text,
		chatId: message.chatId,
		images,
	};
	await env.USER_AGENT.getByName(userId).receive({ kind: "owner", userId, via: "telegram" }, inbound);
	await telegram.typing(message.chatId);
	return new Response(null, { status: 200 });
}

async function artifactImage(env: Env, userId: string, id: string): Promise<Response> {
	const image = IMAGE_ID.test(id) ? await env.USER_AGENT.getByName(userId).browserImage(id) : null;
	const object = image === null ? null : await env.FILES.get(image.key);
	if (image === null || object === null) return new Response("Not found", { status: 404 });
	return new Response(object.body, {
		headers: {
			"Content-Type": image.mediaType,
			"Cache-Control": "private, max-age=86400",
			"Content-Security-Policy": "default-src 'none'",
			"X-Content-Type-Options": "nosniff",
		},
	});
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		if (url.pathname === "/health") return Response.json({ ok: true });
		if (url.pathname === "/api/telegram/webhook" && request.method === "POST")
			return telegramWebhook(request, env);
		if (crossOrigin(request, url)) return new Response("Forbidden", { status: 403 });
		if (url.pathname.startsWith("/api/auth/")) {
			if (!AUTH_ROUTES.has(url.pathname)) return new Response("Not found", { status: 404 });
			if (url.pathname === "/api/auth/email-otp/send-verification-otp" && !(await forOwner(request, env)))
				return Response.json({ success: true });
			return getAuth(env).handler(request);
		}

		const owner = await sessionOwner(env, request);
		if (owner === null) return unauthorized();
		const artifact = /^\/artifacts\/([^/]+)$/.exec(url.pathname)?.[1];
		if (artifact !== undefined && request.method === "GET") return artifactImage(env, owner.userId, artifact);
		if (url.pathname === "/api/me") {
			const me: Me = { email: owner.email, telegramLinked: await isLinked(env.DB, owner.userId) };
			return Response.json(me);
		}
		if (url.pathname === "/api/google" && request.method === "GET")
			return Response.json(await googleClient(env, owner.userId).link());
		if (url.pathname === "/api/telegram/link-code" && request.method === "POST") {
			const { code, expiresAt } = await issueLinkCode(env.DB, owner.userId);
			const username = await telegramClient(env.TELEGRAM_BOT_TOKEN).username();
			return Response.json({ code, expiresAt, username, url: `https://t.me/${username}?start=${code}` });
		}
		if (url.pathname === "/api/memory" && request.method === "GET") {
			const agent = env.USER_AGENT.getByName(owner.userId);
			const [memory, routines] = await Promise.all([agent.memory(), agent.routines()]);
			return Response.json({ ...memory, routines });
		}
		if (url.pathname.startsWith("/api/memory/"))
			return writeMemory(request, url.pathname, env.USER_AGENT.getByName(owner.userId));
		if (url.pathname === "/api/vault" || url.pathname.startsWith("/api/vault/"))
			return vault(request, url.pathname, env.USER_AGENT.getByName(owner.userId));
		if (url.pathname === "/api/browser" || url.pathname.startsWith("/api/browser/"))
			return browser(request, url.pathname, env.USER_AGENT.getByName(owner.userId));
		if (url.pathname === "/api/chat/entries" && request.method === "GET") {
			const query = parseEntryQuery(url.searchParams);
			if (query === null)
				return Response.json(
					{
						error: "expected order=descending&max=<id>, or order=ascending&min=<id>&max=<id> with min <= max",
					},
					{ status: 400 },
				);
			return new Response(await env.USER_AGENT.getByName(owner.userId).entries(query), {
				headers: { "Content-Type": "application/json" },
			});
		}
		if (url.pathname === "/api/chat") return env.USER_AGENT.getByName(owner.userId).fetch(request);
		return new Response("Not found", { status: 404 });
	},
	async scheduled(_controller, env) {
		const email = ownerEmail(env);
		if (email === null) return;
		const owner = await env.DB.prepare("select id from user where lower(email) = ?")
			.bind(email)
			.first<{ id: string }>();
		if (owner !== null) await env.USER_AGENT.getByName(owner.id).runAlarmIfLost();
	},
} satisfies ExportedHandler<Env>;
