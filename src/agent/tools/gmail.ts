import { defineTool } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { AgentDeps } from "../harness";
import { fields, googleFailure, list, textOf } from "./google-result";
import { text } from "./result";
import { untrusted } from "./untrusted";

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const HEADERS = ["From", "To", "Subject", "Date", "Message-ID"];
const BODY_LIMIT = 12_000;
const THREAD_MESSAGES = 20;

const decoder = new TextDecoder();

function decodeBase64Url(data: string): string {
	try {
		const binary = atob(data.replaceAll("-", "+").replaceAll("_", "/"));
		return decoder.decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
	} catch {
		return "";
	}
}

function header(payload: Record<string, unknown>, name: string): string {
	const found = list(payload.headers)
		.map(fields)
		.find((item) => textOf(item.name).toLowerCase() === name.toLowerCase());
	return textOf(found?.value);
}

function plainText(part: Record<string, unknown>): string {
	const data = textOf(fields(part.body).data);
	if (part.mimeType === "text/plain" && data !== "") return decodeBase64Url(data);
	for (const child of list(part.parts)) {
		const found = plainText(fields(child));
		if (found !== "") return found;
	}
	if (part.mimeType === "text/html" && data !== "")
		return decodeBase64Url(data)
			.replace(/<[^>]+>/gu, " ")
			.replace(/\s+/gu, " ");
	return "";
}

function attachments(part: Record<string, unknown>): string[] {
	const own =
		textOf(part.filename) !== "" && textOf(fields(part.body).attachmentId) !== ""
			? [textOf(part.filename)]
			: [];
	return [...own, ...list(part.parts).flatMap((child) => attachments(fields(child)))];
}

function summary(message: Record<string, unknown>) {
	const payload = fields(message.payload);
	return {
		id: textOf(message.id),
		threadId: textOf(message.threadId),
		from: header(payload, "From"),
		to: header(payload, "To"),
		subject: header(payload, "Subject"),
		date: header(payload, "Date"),
		messageId: header(payload, "Message-ID"),
		labels: list(message.labelIds).map(textOf),
		snippet: textOf(message.snippet).slice(0, 500),
	};
}

export function gmailReadTools(deps: Pick<AgentDeps, "google" | "appUrl">) {
	return [
		defineTool({
			name: "gmail_search",
			description:
				"Search the owner's Gmail with Gmail search syntax, such as from:alice newer_than:7d. Returns each message's ids, From, To, Subject, Date, Message-ID, labels and a snippet.",
			parameters: obj({
				query: str({ minLength: 1, maxLength: 1000 }),
				maxResults: opt(int({ minimum: 1, maximum: 25, description: "Default 10." })),
			}),
			replay: "safe",
			async execute({ query, maxResults }) {
				const params = new URLSearchParams({ q: query, maxResults: String(maxResults ?? 10) });
				const listed = await deps.google.call(`${GMAIL}/messages?${params}`);
				if (!listed.ok) return googleFailure(listed, deps.appUrl);
				const ids = list(fields(listed.value).messages).map((item) => textOf(fields(item).id));
				if (ids.length === 0) return text("No messages match.");
				const metadata = new URLSearchParams({ format: "metadata" });
				for (const name of HEADERS) metadata.append("metadataHeaders", name);
				const messages = await Promise.all(
					ids.map((id) => deps.google.call(`${GMAIL}/messages/${encodeURIComponent(id)}?${metadata}`)),
				);
				const failed = messages.find((message) => !message.ok);
				if (failed !== undefined && !failed.ok) return googleFailure(failed, deps.appUrl);
				const found = messages.flatMap((message) => (message.ok ? [summary(fields(message.value))] : []));
				return text(untrusted("gmail", JSON.stringify(found, null, 1)));
			},
		}),
		defineTool({
			name: "gmail_read_thread",
			description:
				"Read the last 20 messages of a Gmail thread, each with its plain-text body and attachment names.",
			parameters: obj({ threadId: str({ minLength: 1, maxLength: 200 }) }),
			replay: "safe",
			async execute({ threadId }) {
				const thread = await deps.google.call(`${GMAIL}/threads/${encodeURIComponent(threadId)}?format=full`);
				if (!thread.ok) return googleFailure(thread, deps.appUrl);
				const messages = list(fields(thread.value).messages)
					.slice(-THREAD_MESSAGES)
					.map((item) => {
						const message = fields(item);
						const payload = fields(message.payload);
						return {
							...summary(message),
							attachments: attachments(payload),
							body: plainText(payload).slice(0, BODY_LIMIT),
						};
					});
				const rendered = JSON.stringify({ threadId, messages }, null, 1);
				return text(untrusted("gmail", rendered, rendered.length));
			},
		}),
	];
}
