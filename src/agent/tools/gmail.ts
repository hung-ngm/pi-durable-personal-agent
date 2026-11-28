import { arr, compile, int, obj, opt, recursive, type Static, str } from "@earendil-works/pi-schema";
import type { AgentDeps } from "../harness";
import { ADDRESS, googleFailure, googleValue } from "./google-result";
import { appTool } from "./manifest";
import { text } from "./result";
import { untrusted } from "./untrusted";

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const HEADERS = ["From", "To", "Subject", "Date", "Message-ID"];
const BODY_LIMIT = 12_000;
const THREAD_MESSAGES = 20;

const decoder = new TextDecoder();
const encoder = new TextEncoder();

function encodeBase64(value: string): string {
	return btoa(Array.from(encoder.encode(value), (byte) => String.fromCharCode(byte)).join(""));
}

const encodeBase64Url = (value: string) =>
	encodeBase64(value).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");

function decodeBase64Url(data: string): string {
	try {
		const binary = atob(data.replaceAll("-", "+").replaceAll("_", "/"));
		return decoder.decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
	} catch {
		return "";
	}
}

type GmailPart = {
	mimeType?: string;
	filename?: string;
	headers?: { name?: string; value?: string }[];
	body?: { data?: string; attachmentId?: string };
	parts?: GmailPart[];
};

const GmailPartSchema = recursive<GmailPart>("GmailPart", (self) =>
	obj(
		{
			mimeType: opt(str()),
			filename: opt(str()),
			headers: opt(arr(obj({ name: opt(str()), value: opt(str()) }, { open: true }))),
			body: opt(obj({ data: opt(str()), attachmentId: opt(str()) }, { open: true })),
			parts: opt(arr(self)),
		},
		{ open: true },
	),
);

const GmailMessageSchema = obj(
	{
		id: opt(str()),
		threadId: opt(str()),
		labelIds: opt(arr(str())),
		snippet: opt(str()),
		payload: opt(GmailPartSchema),
	},
	{ open: true },
);

type GmailMessage = Static<typeof GmailMessageSchema>;

const MessageList = compile(
	obj({ messages: opt(arr(obj({ id: opt(str()) }, { open: true }))) }, { open: true }),
);

const MessageSummary = compile(GmailMessageSchema);

const Thread = compile(obj({ messages: opt(arr(GmailMessageSchema)) }, { open: true }));

const SentMessage = obj({ id: opt(str()), threadId: opt(str()) }, { open: true });

const Sent = compile(SentMessage);

const Draft = compile(obj({ id: opt(str()), message: opt(SentMessage) }, { open: true }));

function header(payload: GmailPart, name: string): string {
	const found = (payload.headers ?? []).find(
		(item) => (item.name ?? "").toLowerCase() === name.toLowerCase(),
	);
	return found?.value ?? "";
}

function plainText(part: GmailPart): string {
	const data = part.body?.data ?? "";
	if (part.mimeType === "text/plain" && data !== "") return decodeBase64Url(data);
	for (const child of part.parts ?? []) {
		const found = plainText(child);
		if (found !== "") return found;
	}
	if (part.mimeType === "text/html" && data !== "")
		return decodeBase64Url(data)
			.replace(/<[^>]+>/gu, " ")
			.replace(/\s+/gu, " ");
	return "";
}

function attachments(part: GmailPart): string[] {
	const filename = part.filename ?? "";
	const own = filename !== "" && (part.body?.attachmentId ?? "") !== "" ? [filename] : [];
	return [...own, ...(part.parts ?? []).flatMap(attachments)];
}

function summary(message: GmailMessage) {
	const payload = message.payload ?? {};
	return {
		id: message.id ?? "",
		threadId: message.threadId ?? "",
		from: header(payload, "From"),
		to: header(payload, "To"),
		subject: header(payload, "Subject"),
		date: header(payload, "Date"),
		messageId: header(payload, "Message-ID"),
		labels: message.labelIds ?? [],
		snippet: (message.snippet ?? "").slice(0, 500),
	};
}

const MessageParameters = obj({
	to: arr(ADDRESS, { minItems: 1, maxItems: 20 }),
	cc: opt(arr(ADDRESS, { maxItems: 20 })),
	bcc: opt(arr(ADDRESS, { maxItems: 20 })),
	subject: str({ minLength: 1, maxLength: 998 }),
	body: str({ minLength: 1, maxLength: 20_000, description: "Plain text." }),
	threadId: opt(str({ minLength: 1, maxLength: 200, description: "The thread to reply in." })),
	inReplyTo: opt(
		str({ minLength: 1, maxLength: 998, description: "The Message-ID of the message this replies to." }),
	),
});

type Outgoing = Omit<Static<typeof MessageParameters>, "threadId">;

const oneLine = (value: string) => value.replace(/[\r\n]+/gu, " ").trim();

const encodedWord = (value: string) =>
	/^[\x20-\x7e]*$/u.test(value) ? value : `=?UTF-8?B?${encodeBase64(value)}?=`;

function rfc822(message: Outgoing, messageId: string): string {
	const addresses = (name: string, values: readonly string[] | undefined) =>
		values === undefined || values.length === 0 ? [] : [`${name}: ${values.map(oneLine).join(", ")}`];
	const reply = message.inReplyTo === undefined ? undefined : oneLine(message.inReplyTo);
	const headers = [
		...addresses("To", message.to),
		...addresses("Cc", message.cc),
		...addresses("Bcc", message.bcc),
		`Subject: ${encodedWord(oneLine(message.subject))}`,
		`Message-ID: ${messageId}`,
		...(reply === undefined ? [] : [`In-Reply-To: ${reply}`, `References: ${reply}`]),
		"MIME-Version: 1.0",
		'Content-Type: text/plain; charset="UTF-8"',
		"Content-Transfer-Encoding: 8bit",
	];
	return encodeBase64Url(`${headers.join("\r\n")}\r\n\r\n${message.body}`);
}

const thread = (threadId: string | undefined) => (threadId === undefined ? {} : { threadId });

export function gmailTools(deps: Pick<AgentDeps, "google" | "appUrl" | "mailDomain">) {
	return [
		appTool({
			name: "gmail_search",
			modes: ["chat", "routine"],
			risk: "none",
			description:
				"Search the owner's Gmail with Gmail search syntax, such as from:alice newer_than:7d. Returns each message's ids, From, To, Subject, Date, Message-ID, labels and a snippet.",
			parameters: obj({
				query: str({ minLength: 1, maxLength: 1000 }),
				maxResults: opt(int({ minimum: 1, maximum: 25, description: "Default 10." })),
			}),
			replay: "safe",
			async execute({ query, maxResults }) {
				const params = new URLSearchParams({ q: query, maxResults: String(maxResults ?? 10) });
				const listed = googleValue(await deps.google.call(`${GMAIL}/messages?${params}`), MessageList);
				if (!listed.ok) return googleFailure(listed, deps.appUrl);
				const ids = (listed.value.messages ?? []).map((item) => item.id ?? "");
				if (ids.length === 0) return text("No messages match.");
				const metadata = new URLSearchParams({ format: "metadata" });
				for (const name of HEADERS) metadata.append("metadataHeaders", name);
				const messages = await Promise.all(
					ids.map(async (id) =>
						googleValue(
							await deps.google.call(`${GMAIL}/messages/${encodeURIComponent(id)}?${metadata}`),
							MessageSummary,
						),
					),
				);
				const failed = messages.find((message) => !message.ok);
				if (failed !== undefined && !failed.ok) return googleFailure(failed, deps.appUrl);
				const found = messages.flatMap((message) => (message.ok ? [summary(message.value)] : []));
				return text(untrusted("gmail", JSON.stringify(found, null, 1)));
			},
		}),
		appTool({
			name: "gmail_read_thread",
			modes: ["chat", "routine"],
			risk: "none",
			description:
				"Read the last 20 messages of a Gmail thread, each with its plain-text body and attachment names.",
			parameters: obj({ threadId: str({ minLength: 1, maxLength: 200 }) }),
			replay: "safe",
			async execute({ threadId }) {
				const thread = googleValue(
					await deps.google.call(`${GMAIL}/threads/${encodeURIComponent(threadId)}?format=full`),
					Thread,
				);
				if (!thread.ok) return googleFailure(thread, deps.appUrl);
				const messages = (thread.value.messages ?? []).slice(-THREAD_MESSAGES).map((message) => {
					const payload = message.payload ?? {};
					return {
						...summary(message),
						attachments: attachments(payload),
						body: plainText(payload).slice(0, BODY_LIMIT),
					};
				});
				return text(untrusted("gmail", JSON.stringify({ threadId, messages }, null, 1)));
			},
		}),
		appTool({
			name: "gmail_create_draft",
			modes: ["chat", "routine"],
			risk: "audit",
			description:
				"Save an email as a draft in the owner's Gmail without sending it. Runs without approval, so use it to prepare mail the owner sends later. To reply, pass threadId and inReplyTo from gmail_search.",
			parameters: MessageParameters,
			async execute(args, api, context) {
				const id = await api.memo("message", crypto.randomUUID(), context);
				const raw = rfc822(args, `<pda-${id}@${deps.mailDomain}>`);
				const created = googleValue(
					await deps.google.call(`${GMAIL}/drafts`, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ message: { raw, ...thread(args.threadId) } }),
					}),
					Draft,
				);
				if (!created.ok) return googleFailure(created, deps.appUrl);
				const { id: draftId, message } = created.value;
				return text(
					JSON.stringify({
						draftId: draftId ?? "",
						messageId: message?.id ?? "",
						threadId: message?.threadId ?? "",
					}),
				);
			},
		}),
		appTool({
			name: "gmail_send",
			modes: ["chat", "routine"],
			risk: "approve",
			description:
				"Send an email from the owner's Gmail. The owner approves the exact email first. To reply, pass threadId and inReplyTo from gmail_search.",
			parameters: MessageParameters,
			async execute(args, api, context) {
				const id = await api.memo("message", crypto.randomUUID(), context);
				const raw = rfc822(args, `<pda-${id}@${deps.mailDomain}>`);
				const sent = googleValue(
					await deps.google.call(`${GMAIL}/messages/send`, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ raw, ...thread(args.threadId) }),
					}),
					Sent,
				);
				if (!sent.ok) return googleFailure(sent, deps.appUrl);
				const { id: messageId, threadId } = sent.value;
				return text(JSON.stringify({ messageId: messageId ?? "", threadId: threadId ?? "" }));
			},
		}),
	];
}
