import type { Channel, ChannelLimits, ReplyImage, SendResult } from "./channel";
import { chunkMarkdown, telegramHtml, telegramPlain } from "./telegram-html";

const API = "https://api.telegram.org";

const TELEGRAM_LIMITS: ChannelLimits = {
	perChatPerSecond: 1,
	perGroupPerMinute: 20,
	totalPerSecond: 30,
	maxTextLength: 4096,
};

const MAX_CAPTION_LENGTH = 1024;

export type TelegramMessage = {
	updateId: number;
	userId: string;
	chatId: string;
	text: string;
	photoFileId?: string;
};

export function webhookAuthorized(request: Request, secret: string): boolean {
	const header = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
	if (header === null || secret === "") return false;
	const encoder = new TextEncoder();
	const left = encoder.encode(header);
	const right = encoder.encode(secret);
	return left.byteLength === right.byteLength && crypto.subtle.timingSafeEqual(left, right);
}

export type TelegramTap = {
	updateId: number;
	callbackId: string;
	userId: string;
	chatId: string;
	approvalId: string;
	allow: boolean;
};

export type Button = { text: string; data: string };

type Update = {
	update_id?: unknown;
	callback_query?: {
		id?: unknown;
		from?: { id?: unknown; is_bot?: unknown };
		data?: unknown;
		message?: { chat?: { id?: unknown; type?: unknown } };
	};
	message?: {
		from?: { id?: unknown; is_bot?: unknown };
		chat?: { id?: unknown; type?: unknown };
		text?: unknown;
		caption?: unknown;
		photo?: { file_id?: unknown; file_size?: unknown }[];
	};
};

export function parsePrivateMessage(body: unknown): TelegramMessage | null {
	const update = asUpdate(body);
	const message = update?.message;
	if (typeof update?.update_id !== "number" || !isObject(message)) return null;
	const { from, chat } = message;
	if (!isObject(from) || typeof from.id !== "number" || from.is_bot === true) return null;
	if (!isObject(chat) || chat.type !== "private" || chat.id !== from.id) return null;
	const largest = Array.isArray(message.photo) ? message.photo.at(-1) : undefined;
	const photo = isObject(largest) ? largest.file_id : undefined;
	const text =
		typeof message.text === "string"
			? message.text
			: typeof message.caption === "string"
				? message.caption
				: "";
	if (text === "" && typeof photo !== "string") return null;
	return {
		updateId: update.update_id,
		userId: String(from.id),
		chatId: String(chat.id),
		text,
		...(typeof photo === "string" ? { photoFileId: photo } : {}),
	};
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asUpdate(body: unknown): Update | null {
	return isObject(body) ? (body as Update) : null;
}

export function decisionData(approvalId: string, allow: boolean): string {
	return `${allow ? "approve" : "deny"}:${approvalId}`;
}

export function parseTap(body: unknown): TelegramTap | null {
	const update = asUpdate(body);
	const query = update?.callback_query;
	if (typeof update?.update_id !== "number" || !isObject(query) || typeof query.id !== "string") return null;
	const { from, data } = query;
	const chat = isObject(query.message) ? query.message.chat : undefined;
	if (!isObject(from) || typeof from.id !== "number" || from.is_bot === true) return null;
	if (!isObject(chat) || chat.type !== "private" || chat.id !== from.id || typeof data !== "string")
		return null;
	const decision = /^(approve|deny):([A-Za-z0-9-]{1,48})$/.exec(data);
	if (decision?.[1] === undefined || decision[2] === undefined) return null;
	return {
		updateId: update.update_id,
		callbackId: query.id,
		userId: String(from.id),
		chatId: String(chat.id),
		approvalId: decision[2],
		allow: decision[1] === "approve",
	};
}

export function startCode(text: string): string | null {
	return /^\/start(?:@\w+)?\s+([A-Za-z0-9_-]{1,64})$/.exec(text.trim())?.[1] ?? null;
}

type ApiResponse<T> =
	| { ok: true; result: T }
	| { ok: false; error_code?: number; description?: string; parameters?: { retry_after?: number } };

export function telegramClient(token: string) {
	const call = async <T>(
		method: string,
		body: object | FormData,
	): Promise<{ status: number; data: ApiResponse<T> }> => {
		const response = await fetch(`${API}/bot${token}/${method}`, {
			method: "POST",
			...(body instanceof FormData
				? { body }
				: { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
		});
		return { status: response.status, data: (await response.json()) as ApiResponse<T> };
	};

	const deliver = async (
		method: string,
		body: object | FormData,
	): Promise<SendResult | { kind: "sent"; messageId: number | null }> => {
		let reply: { status: number; data: ApiResponse<{ message_id?: number }> };
		try {
			reply = await call<{ message_id?: number }>(method, body);
		} catch (error) {
			return { kind: "unknown", detail: String(error) };
		}
		const { status, data } = reply;
		if (data.ok) return { kind: "sent", messageId: data.result.message_id ?? null };
		if (status === 429) return { kind: "retry", afterSeconds: data.parameters?.retry_after ?? 1 };
		const detail = `${status} ${data.description ?? ""}`.trim();
		return status >= 400 && status < 500 ? { kind: "rejected", detail } : { kind: "unknown", detail };
	};

	const send = async (chatId: string, markdown: string): Promise<SendResult> => {
		const formatted = await deliver("sendMessage", {
			chat_id: chatId,
			text: telegramHtml(markdown),
			parse_mode: "HTML",
		});
		if (formatted.kind !== "rejected" || !formatted.detail.startsWith("400")) return formatted;
		return deliver("sendMessage", { chat_id: chatId, text: telegramPlain(markdown) });
	};

	const chunk = (markdown: string) => chunkMarkdown(markdown, TELEGRAM_LIMITS.maxTextLength);

	const sendImages = (chatId: string, images: ReplyImage[]): Promise<SendResult> => {
		const form = new FormData();
		form.set("chat_id", chatId);
		const file = (image: ReplyImage) => new Blob([image.bytes], { type: image.mediaType });
		const caption = (image: ReplyImage) => [...image.label].slice(0, MAX_CAPTION_LENGTH).join("");
		const [only] = images;
		if (images.length === 1 && only !== undefined) {
			form.set("photo", file(only), "image");
			form.set("caption", caption(only));
			return deliver("sendPhoto", form);
		}
		images.forEach((image, index) => {
			form.set(`photo${index}`, file(image), `image${index}`);
		});
		const media = images.map((image, index) => ({
			type: "photo",
			media: `attach://photo${index}`,
			caption: caption(image),
		}));
		form.set("media", JSON.stringify(media));
		return deliver("sendMediaGroup", form);
	};

	const channel: Channel = { id: "telegram", limits: TELEGRAM_LIMITS, chunk, send, sendImages };

	return {
		channel,
		sendWithButtons(chatId: string, text: string, buttons: Button[]) {
			return deliver("sendMessage", {
				chat_id: chatId,
				text,
				...(buttons.length === 0
					? {}
					: {
							reply_markup: {
								inline_keyboard: [
									buttons.map((button) => ({ text: button.text, callback_data: button.data })),
								],
							},
						}),
			});
		},
		replaceText(chatId: string, messageId: number, text: string) {
			return deliver("editMessageText", { chat_id: chatId, message_id: messageId, text });
		},
		async answerTap(callbackId: string, text: string): Promise<void> {
			await call("answerCallbackQuery", { callback_query_id: callbackId, text }).catch(() => undefined);
		},
		async typing(chatId: string): Promise<void> {
			await call("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => undefined);
		},
		async username(): Promise<string> {
			const { data } = await call<{ username: string }>("getMe", {});
			if (!data.ok) throw new Error(`getMe failed: ${data.description ?? data.error_code}`);
			return data.result.username;
		},
		async download(fileId: string): Promise<{ bytes: ArrayBuffer; contentType: string }> {
			const { data } = await call<{ file_path?: string }>("getFile", { file_id: fileId });
			if (!data.ok || data.result.file_path === undefined) throw new Error("getFile failed");
			const response = await fetch(`${API}/file/bot${token}/${data.result.file_path}`).catch(() => {
				throw new Error("File download failed: network error");
			});
			if (!response.ok) throw new Error(`File download failed: ${response.status}`);
			return {
				bytes: await response.arrayBuffer(),
				contentType: response.headers.get("Content-Type") ?? "application/octet-stream",
			};
		},
	};
}
