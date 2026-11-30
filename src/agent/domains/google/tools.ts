import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import { arr, compile, int, map, obj, opt, recursive, type Static, str } from "@earendil-works/pi-schema";
import type { GoogleFailure } from "../../../integrations/google";
import { fromBase64Url, toBase64, toBase64Url } from "../../../lib/encoding";
import { type AgentDeps, appTool, text, untrusted } from "../../tool-kit";

function googleFailure(result: GoogleFailure, appUrl: string): ToolExecutionResult {
	const settings = `${appUrl}/settings`;
	switch (result.error) {
		case "unlinked":
			return text(`Google is not linked. Send the owner this link to link it: ${settings}`, true);
		case "relink":
			return text(
				`Google needs to be linked again (${result.detail}). Send the owner this link: ${settings}`,
				true,
			);
		case "rate_limited":
			return text("Google is rate limiting requests. Try again in a minute.", true);
		case "failed":
			return text(`The Google request failed: ${result.detail}.`, true);
	}
}

const ADDRESS = str({ minLength: 3, maxLength: 320, pattern: '^[^\\s@,;<>"]+@[^\\s@,;<>"]+$' });

type Outgoing = {
	to: readonly string[];
	cc?: readonly string[];
	bcc?: readonly string[];
	subject: string;
	body: string;
	inReplyTo?: string;
};

const decoder = new TextDecoder();
const encoder = new TextEncoder();

function decodeBase64Url(data: string): string {
	try {
		return decoder.decode(fromBase64Url(data));
	} catch {
		return "";
	}
}

const oneLine = (value: string) => value.replace(/[\r\n]+/gu, " ").trim();

const encodedWord = (value: string) =>
	/^[\x20-\x7e]*$/u.test(value) ? value : `=?UTF-8?B?${toBase64(encoder.encode(value))}?=`;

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
	return toBase64Url(encoder.encode(`${headers.join("\r\n")}\r\n\r\n${message.body}`));
}

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const HEADERS = ["From", "To", "Subject", "Date", "Message-ID"];
const BODY_LIMIT = 12_000;
const THREAD_MESSAGES = 20;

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
	obj({ messages: opt(arr(obj({ id: str({ minLength: 1 }) }, { open: true }))) }, { open: true }),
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
				const listed = await deps.google.call(`${GMAIL}/messages?${params}`, MessageList);
				if (!listed.ok) return googleFailure(listed, deps.appUrl);
				const ids = (listed.value.messages ?? []).map((item) => item.id);
				if (ids.length === 0) return text("No messages match.");
				const metadata = new URLSearchParams({ format: "metadata" });
				for (const name of HEADERS) metadata.append("metadataHeaders", name);
				const messages = await Promise.all(
					ids.map((id) =>
						deps.google.call(`${GMAIL}/messages/${encodeURIComponent(id)}?${metadata}`, MessageSummary),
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
				const thread = await deps.google.call(
					`${GMAIL}/threads/${encodeURIComponent(threadId)}?format=full`,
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
				const created = await deps.google.call(`${GMAIL}/drafts`, Draft, {
					method: "POST",
					body: { message: { raw, ...thread(args.threadId) } },
				});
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
				const sent = await deps.google.call(`${GMAIL}/messages/send`, Sent, {
					method: "POST",
					body: { raw, ...thread(args.threadId) },
				});
				if (!sent.ok) return googleFailure(sent, deps.appUrl);
				const { id: messageId, threadId } = sent.value;
				return text(JSON.stringify({ messageId: messageId ?? "", threadId: threadId ?? "" }));
			},
		}),
	];
}

const CALENDAR = "https://www.googleapis.com/calendar/v3";
const EVENT_FIELDS =
	"items(id,status,summary,description,location,start,end,attendees(email,responseStatus),htmlLink)";

const EventTime = opt(obj({ dateTime: opt(str()), date: opt(str()), timeZone: opt(str()) }, { open: true }));

const EventSchema = obj(
	{
		id: opt(str()),
		status: opt(str()),
		summary: opt(str()),
		htmlLink: opt(str()),
		start: EventTime,
		end: EventTime,
	},
	{ open: true },
);

const EventList = compile(obj({ items: opt(arr(EventSchema)) }, { open: true }));

const CreatedEvent = compile(EventSchema);

const Reason = obj({ reason: opt(str()) }, { open: true });

const Period = obj({ start: opt(str()), end: opt(str()) }, { open: true });

const FreeBusy = compile(
	obj(
		{
			calendars: opt(map(obj({ busy: opt(arr(Period)), errors: opt(arr(Reason)) }, { open: true }))),
		},
		{ open: true },
	),
);

const instant = (description: string) =>
	str({ minLength: 1, maxLength: 40, description: `${description}, RFC 3339 with an offset.` });

const timezone = () => opt(str({ minLength: 1, maxLength: 64, description: "IANA time zone. Default UTC." }));

export function calendarTools(deps: Pick<AgentDeps, "google" | "appUrl">) {
	return [
		appTool({
			name: "calendar_list_events",
			modes: ["chat", "routine"],
			risk: "none",
			description: "List the events of one of the owner's Google calendars in an exact time range.",
			parameters: obj({
				calendarId: opt(str({ minLength: 1, maxLength: 200, description: "Default primary." })),
				timeMin: instant("Start of the range"),
				timeMax: instant("End of the range"),
				maxResults: opt(int({ minimum: 1, maximum: 50, description: "Default 20." })),
			}),
			replay: "safe",
			async execute({ calendarId, timeMin, timeMax, maxResults }) {
				const params = new URLSearchParams({
					timeMin,
					timeMax,
					maxResults: String(maxResults ?? 20),
					singleEvents: "true",
					orderBy: "startTime",
					fields: EVENT_FIELDS,
				});
				const calendar = encodeURIComponent(calendarId ?? "primary");
				const listed = await deps.google.call(
					`${CALENDAR}/calendars/${calendar}/events?${params}`,
					EventList,
				);
				if (!listed.ok) return googleFailure(listed, deps.appUrl);
				const events = listed.value.items ?? [];
				if (events.length === 0) return text("No events in that range.");
				return text(untrusted("calendar", JSON.stringify(events, null, 1)));
			},
		}),
		appTool({
			name: "calendar_check_availability",
			modes: ["chat", "routine"],
			risk: "none",
			description: "Check the busy periods of up to 10 Google calendars in an exact time range.",
			parameters: obj({
				calendars: opt(arr(str({ minLength: 1, maxLength: 200 }), { minItems: 1, maxItems: 10 })),
				timeMin: instant("Start of the range"),
				timeMax: instant("End of the range"),
				timezone: timezone(),
			}),
			replay: "safe",
			async execute({ calendars, timeMin, timeMax, timezone }) {
				const ids = calendars ?? ["primary"];
				const busy = await deps.google.call(`${CALENDAR}/freeBusy`, FreeBusy, {
					method: "POST",
					body: { timeMin, timeMax, timeZone: timezone ?? "UTC", items: ids.map((id) => ({ id })) },
				});
				if (!busy.ok) return googleFailure(busy, deps.appUrl);
				const found = Object.entries(busy.value.calendars ?? {}).map(([id, entry]) => ({
					calendar: id,
					busy: (entry.busy ?? []).map((period) => ({ start: period.start ?? "", end: period.end ?? "" })),
					errors: (entry.errors ?? []).map((error) => error.reason ?? ""),
				}));
				const errors = found.flatMap((entry) => entry.errors.map((reason) => `${entry.calendar}: ${reason}`));
				if (errors.length > 0) return text(`Could not read availability for ${errors.join(", ")}.`, true);
				return text(
					JSON.stringify(found.map(({ calendar, busy: periods }) => ({ calendar, busy: periods }))),
				);
			},
		}),
		appTool({
			name: "calendar_create_event",
			modes: ["chat", "routine"],
			risk: "approve",
			description:
				"Create a private, confirmed event on one of the owner's Google calendars. The owner approves it first. Google emails invitations only when attendees is not empty.",
			parameters: obj({
				summary: str({ minLength: 1, maxLength: 1000 }),
				start: instant("Start"),
				end: instant("End"),
				timezone: timezone(),
				attendees: opt(arr(ADDRESS, { maxItems: 50 })),
				calendarId: opt(str({ minLength: 1, maxLength: 200, description: "Default primary." })),
				description: opt(str({ maxLength: 8000 })),
				location: opt(str({ maxLength: 1000 })),
			}),
			async execute(args, api, context) {
				const id = await api.memo("event", crypto.randomUUID().replaceAll("-", ""), context);
				const events = `${CALENDAR}/calendars/${encodeURIComponent(args.calendarId ?? "primary")}/events`;
				const attendees = args.attendees ?? [];
				const zone = args.timezone ?? "UTC";
				const params = new URLSearchParams({ sendUpdates: attendees.length > 0 ? "all" : "none" });
				let created = await deps.google.call(`${events}?${params}`, CreatedEvent, {
					method: "POST",
					body: {
						id,
						summary: args.summary,
						description: args.description,
						location: args.location,
						start: { dateTime: args.start, timeZone: zone },
						end: { dateTime: args.end, timeZone: zone },
						attendees: attendees.map((email) => ({ email })),
						status: "confirmed",
						visibility: "private",
					},
				});
				if (!created.ok && created.status === 409)
					created = await deps.google.call(`${events}/${id}`, CreatedEvent);
				if (!created.ok) return googleFailure(created, deps.appUrl);
				const { id: eventId, status, summary, start, end, htmlLink } = created.value;
				return text(
					JSON.stringify({
						id: eventId ?? "",
						status: status ?? "",
						summary: summary ?? "",
						start,
						end,
						link: htmlLink ?? "",
					}),
				);
			},
		}),
	];
}

const SEARCH = "https://people.googleapis.com/v1/people:searchContacts";
const READ_MASK = "names,emailAddresses,phoneNumbers,organizations";

const SearchResponse = compile(
	obj(
		{
			results: opt(
				arr(
					obj(
						{
							person: opt(
								obj(
									{
										names: opt(arr(obj({ displayName: opt(str()) }, { open: true }))),
										emailAddresses: opt(arr(obj({ value: opt(str()) }, { open: true }))),
										phoneNumbers: opt(arr(obj({ value: opt(str()) }, { open: true }))),
										organizations: opt(arr(obj({ name: opt(str()) }, { open: true }))),
									},
									{ open: true },
								),
							),
						},
						{ open: true },
					),
				),
			),
		},
		{ open: true },
	),
);

const present = (value: string | undefined) => (value === undefined || value === "" ? [] : [value]);

export function contactsTools(deps: Pick<AgentDeps, "google" | "appUrl">) {
	return [
		appTool({
			name: "contacts_search",
			modes: ["chat", "routine"],
			risk: "none",
			description:
				"Search the owner's Google Contacts by name, email address or phone number. Returns names, email addresses, phone numbers and organizations.",
			parameters: obj({
				query: str({ minLength: 1, maxLength: 200 }),
				pageSize: opt(int({ minimum: 1, maximum: 20, description: "Default 10." })),
			}),
			replay: "safe",
			async execute({ query, pageSize }) {
				const params = new URLSearchParams({ query, readMask: READ_MASK, pageSize: String(pageSize ?? 10) });
				const search = () => deps.google.call(`${SEARCH}?${params}`, SearchResponse);
				let found = await search();
				if (found.ok && (found.value.results ?? []).length === 0) {
					const warm = await deps.google.call(
						`${SEARCH}?${new URLSearchParams({ query: "", readMask: READ_MASK })}`,
						SearchResponse,
					);
					if (!warm.ok) return googleFailure(warm, deps.appUrl);
					found = await search();
				}
				if (!found.ok) return googleFailure(found, deps.appUrl);
				const contacts = (found.value.results ?? []).map(({ person = {} }) => ({
					names: (person.names ?? []).flatMap((item) => present(item.displayName)),
					emails: (person.emailAddresses ?? []).flatMap((item) => present(item.value)),
					phones: (person.phoneNumbers ?? []).flatMap((item) => present(item.value)),
					organizations: (person.organizations ?? []).flatMap((item) => present(item.name)),
				}));
				if (contacts.length === 0) return text("No contacts match.");
				return text(untrusted("contacts", JSON.stringify(contacts, null, 1)));
			},
		}),
	];
}
