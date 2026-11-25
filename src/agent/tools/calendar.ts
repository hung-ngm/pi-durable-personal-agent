import { defineTool } from "@earendil-works/pi-durable";
import { arr, int, obj, opt, str } from "@earendil-works/pi-schema";
import type { AgentDeps } from "../harness";
import { fields, googleFailure, list, textOf } from "./google-result";
import { text } from "./result";
import { untrusted } from "./untrusted";

const CALENDAR = "https://www.googleapis.com/calendar/v3";
const EVENT_FIELDS =
	"items(id,status,summary,description,location,start,end,attendees(email,responseStatus),htmlLink)";

const instant = (description: string) =>
	str({ minLength: 1, maxLength: 40, description: `${description}, RFC 3339 with an offset.` });

export function calendarReadTools(deps: Pick<AgentDeps, "google" | "appUrl">) {
	return [
		defineTool({
			name: "calendar_list_events",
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
				const listed = await deps.google.call(`${CALENDAR}/calendars/${calendar}/events?${params}`);
				if (!listed.ok) return googleFailure(listed, deps.appUrl);
				const events = list(fields(listed.value).items);
				if (events.length === 0) return text("No events in that range.");
				return text(untrusted("calendar", JSON.stringify(events, null, 1)));
			},
		}),
		defineTool({
			name: "calendar_check_availability",
			description: "Check the busy periods of up to 10 Google calendars in an exact time range.",
			parameters: obj({
				calendars: opt(arr(str({ minLength: 1, maxLength: 200 }), { minItems: 1, maxItems: 10 })),
				timeMin: instant("Start of the range"),
				timeMax: instant("End of the range"),
				timezone: opt(str({ minLength: 1, maxLength: 64, description: "IANA time zone. Default UTC." })),
			}),
			replay: "safe",
			async execute({ calendars, timeMin, timeMax, timezone }) {
				const ids = calendars ?? ["primary"];
				const busy = await deps.google.call(`${CALENDAR}/freeBusy`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						timeMin,
						timeMax,
						timeZone: timezone ?? "UTC",
						items: ids.map((id) => ({ id })),
					}),
				});
				if (!busy.ok) return googleFailure(busy, deps.appUrl);
				const found = Object.entries(fields(fields(busy.value).calendars)).map(([id, value]) => {
					const entry = fields(value);
					return {
						calendar: id,
						busy: list(entry.busy).map((period) => ({
							start: textOf(fields(period).start),
							end: textOf(fields(period).end),
						})),
						errors: list(entry.errors).map((error) => textOf(fields(error).reason)),
					};
				});
				const errors = found.flatMap((entry) => entry.errors.map((reason) => `${entry.calendar}: ${reason}`));
				if (errors.length > 0) return text(`Could not read availability for ${errors.join(", ")}.`, true);
				return text(
					JSON.stringify(found.map(({ calendar, busy: periods }) => ({ calendar, busy: periods }))),
				);
			},
		}),
	];
}
