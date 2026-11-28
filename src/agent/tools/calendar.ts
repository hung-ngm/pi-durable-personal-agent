import { arr, compile, int, map, obj, opt, str } from "@earendil-works/pi-schema";
import type { AgentDeps } from "../harness";
import { ADDRESS, googleFailure, googleValue } from "./google-result";
import { appTool } from "./manifest";
import { text } from "./result";
import { untrusted } from "./untrusted";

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
				const listed = googleValue(
					await deps.google.call(`${CALENDAR}/calendars/${calendar}/events?${params}`),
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
				const busy = googleValue(
					await deps.google.call(`${CALENDAR}/freeBusy`, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							timeMin,
							timeMax,
							timeZone: timezone ?? "UTC",
							items: ids.map((id) => ({ id })),
						}),
					}),
					FreeBusy,
				);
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
				let event = await deps.google.call(`${events}?${params}`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						id,
						summary: args.summary,
						description: args.description,
						location: args.location,
						start: { dateTime: args.start, timeZone: zone },
						end: { dateTime: args.end, timeZone: zone },
						attendees: attendees.map((email) => ({ email })),
						status: "confirmed",
						visibility: "private",
					}),
				});
				if (!event.ok && event.status === 409) event = await deps.google.call(`${events}/${id}`);
				const created = googleValue(event, CreatedEvent);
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
