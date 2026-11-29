import {
	arr,
	bool,
	compile,
	lit,
	num,
	obj,
	opt,
	type Schema,
	type Static,
	str,
	union,
	unknown,
	type Validator,
} from "@earendil-works/pi-schema";
import type { Channel, ChannelLimits, ReplyImage, SendResult } from "./channel";
import { chunkMarkdown, telegramHtml, telegramPlain } from "./telegram-html";

const API = "https://api.telegram.org";

const TELEGRAM_LIMITS: ChannelLimits = {
	perChatPerSecond: 1,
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

const Sender = obj({ id: num(), is_bot: opt(bool()) }, { open: true });

export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

const PrivateChat = obj({ id: num(), type: lit("private") }, { open: true });

const MessageUpdate = compile(
	obj(
		{
			update_id: num(),
			message: obj(
				{
					from: Sender,
					chat: PrivateChat,
					text: opt(str()),
					caption: opt(str()),
					photo: opt(arr(obj({ file_id: opt(str()), file_size: opt(num()) }, { open: true }))),
				},
				{ open: true },
			),
		},
		{ open: true },
	),
);

const TapUpdate = compile(
	obj(
		{
			update_id: num(),
			callback_query: obj(
				{ id: str(), from: Sender, data: str(), message: obj({ chat: PrivateChat }, { open: true }) },
				{ open: true },
			),
		},
		{ open: true },
	),
);

export function parsePrivateMessage(body: unknown): TelegramMessage | null {
	if (!MessageUpdate.check(body)) return null;
	const { from, chat, photo: sizes } = body.message;
	if (from.is_bot === true || chat.id !== from.id) return null;
	const photo = sizes?.findLast((size) => (size.file_size ?? 0) <= MAX_PHOTO_BYTES)?.file_id;
	const text = body.message.text ?? body.message.caption ?? "";
	if (text === "" && photo === undefined) return null;
	return {
		updateId: body.update_id,
		userId: String(from.id),
		chatId: String(chat.id),
		text,
		...(photo === undefined ? {} : { photoFileId: photo }),
	};
}

export function decisionData(approvalId: string, allow: boolean): string {
	return `${allow ? "approve" : "deny"}:${approvalId}`;
}

export function parseTap(body: unknown): TelegramTap | null {
	if (!TapUpdate.check(body)) return null;
	const query = body.callback_query;
	const { from, data } = query;
	const { chat } = query.message;
	if (from.is_bot === true || chat.id !== from.id) return null;
	const decision = /^(approve|deny):([A-Za-z0-9-]{1,48})$/.exec(data);
	if (decision?.[1] === undefined || decision[2] === undefined) return null;
	return {
		updateId: body.update_id,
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

const apiResponseSchema = <T>(result: Schema<T>) =>
	union([
		obj({ ok: lit(true), result }, { open: true }),
		obj(
			{
				ok: lit(false),
				error_code: opt(num()),
				description: opt(str()),
				parameters: opt(obj({ retry_after: opt(num()) }, { open: true })),
			},
			{ open: true },
		),
	]);

type ApiResponse<T> = Static<ReturnType<typeof apiResponseSchema<T>>>;

const AnyReply = compile(apiResponseSchema(unknown()));
const MeReply = compile(apiResponseSchema(obj({ username: str() }, { open: true })));
const FileReply = compile(
	apiResponseSchema(obj({ file_path: opt(str()), file_size: opt(num()) }, { open: true })),
);
const SentMessage = compile(obj({ message_id: num() }, { open: true }));

export function telegramClient(token: string) {
	const call = async <T>(
		method: string,
		body: object | FormData,
		reply: Validator<ApiResponse<T>>,
	): Promise<{ status: number; data: ApiResponse<T> }> => {
		const response = await fetch(`${API}/bot${token}/${method}`, {
			method: "POST",
			...(body instanceof FormData
				? { body }
				: { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
		});
		const data: unknown = await response.json();
		if (!reply.check(data)) throw new Error(`${method} returned an unexpected response`);
		return { status: response.status, data };
	};

	const deliver = async (
		method: string,
		body: object | FormData,
	): Promise<Exclude<SendResult, { kind: "sent" }> | { kind: "sent"; messageId: number | null }> => {
		let reply: { status: number; data: ApiResponse<unknown> };
		try {
			reply = await call(method, body, AnyReply);
		} catch (error) {
			return { kind: "unknown", detail: String(error) };
		}
		const { status, data } = reply;
		if (data.ok)
			return { kind: "sent", messageId: SentMessage.check(data.result) ? data.result.message_id : null };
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
			await call("answerCallbackQuery", { callback_query_id: callbackId, text }, AnyReply).catch(
				() => undefined,
			);
		},
		async typing(chatId: string): Promise<void> {
			await call("sendChatAction", { chat_id: chatId, action: "typing" }, AnyReply).catch(() => undefined);
		},
		async username(): Promise<string> {
			const { data } = await call("getMe", {}, MeReply);
			if (!data.ok) throw new Error(`getMe failed: ${data.description ?? data.error_code}`);
			return data.result.username;
		},
		async download(fileId: string): Promise<{ bytes: ArrayBuffer; contentType: string }> {
			const { data } = await call("getFile", { file_id: fileId }, FileReply);
			if (!data.ok || data.result.file_path === undefined) throw new Error("getFile failed");
			if ((data.result.file_size ?? 0) > MAX_PHOTO_BYTES) throw new Error("The file is too large");
			const response = await fetch(`${API}/file/bot${token}/${data.result.file_path}`).catch(() => {
				throw new Error("File download failed: network error");
			});
			if (!response.ok) throw new Error(`File download failed: ${response.status}`);
			if (Number(response.headers.get("Content-Length") ?? 0) > MAX_PHOTO_BYTES)
				throw new Error("The file is too large");
			const bytes = await response.arrayBuffer();
			if (bytes.byteLength > MAX_PHOTO_BYTES) throw new Error("The file is too large");
			return { bytes, contentType: response.headers.get("Content-Type") ?? "application/octet-stream" };
		},
	};
}

export type TelegramClient = ReturnType<typeof telegramClient>;
