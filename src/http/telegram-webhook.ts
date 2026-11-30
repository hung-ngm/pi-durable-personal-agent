import type { Inbound } from "../agent/core/inbound";
import { linkedUser, redeemLinkCode } from "../auth/telegram-link";
import {
	parsePrivateMessage,
	parseTap,
	startCode,
	telegramClient,
	webhookAuthorized,
} from "../channels/telegram/client";
import { errorResponse } from "./router";

export async function telegramWebhook(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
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
