export type Timing =
	| { kind: "once"; at: number }
	| { kind: "interval"; anchoredAt: number; everyMinutes: number }
	| { kind: "calendar"; repeat: "daily" | "weekdays"; time: string; tz: string }
	| { kind: "calendar"; repeat: "weekly"; weekday: number; time: string; tz: string };

export type MissedRunRule = "skip" | "run_once";

const DAY_MS = 86_400_000;
const SEARCH_DAYS = 14;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

type ZonedParts = {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
	weekday: number;
};

const formatters = new Map<string, Intl.DateTimeFormat>();

function zonedParts(at: number, tz: string): ZonedParts {
	let formatter = formatters.get(tz);
	if (formatter === undefined) {
		formatter = new Intl.DateTimeFormat("en-US", {
			timeZone: tz,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hour12: false,
			weekday: "short",
		});
		formatters.set(tz, formatter);
	}
	const parts = formatter.formatToParts(new Date(at));
	const value = (type: Intl.DateTimeFormatPartTypes) =>
		parts.find((part) => part.type === type)?.value ?? "0";
	return {
		year: Number(value("year")),
		month: Number(value("month")),
		day: Number(value("day")),
		hour: Number(value("hour")) % 24,
		minute: Number(value("minute")),
		second: Number(value("second")),
		weekday: Math.max(0, WEEKDAYS.indexOf(value("weekday"))),
	};
}

function zoneOffset(at: number, tz: string): number {
	const p = zonedParts(at, tz);
	return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - at;
}

function fromWallClock(
	tz: string,
	year: number,
	month: number,
	day: number,
	hour: number,
	minute: number,
): number {
	const resolved = resolveNaive(Date.UTC(year, month - 1, day, hour, minute), tz);
	const readBack = zonedParts(resolved, tz);
	const skippedByDstGap = readBack.hour !== hour || readBack.minute !== minute;
	return skippedByDstGap ? resolveNaive(Date.UTC(year, month - 1, day, hour + 1, minute), tz) : resolved;
}

function resolveNaive(naive: number, tz: string): number {
	return naive - zoneOffset(naive - zoneOffset(naive, tz), tz);
}

type Calendar = Extract<Timing, { kind: "calendar" }>;

function calendarRuns(timing: Calendar, around: number, direction: 1 | -1): Iterable<number> {
	const [hour, minute] = timing.time.split(":").map(Number) as [number, number];
	const start = zonedParts(around, timing.tz);
	const midnight = Date.UTC(start.year, start.month - 1, start.day);
	return (function* () {
		for (let offset = 0; offset <= SEARCH_DAYS; offset += 1) {
			const day = new Date(midnight + direction * offset * DAY_MS);
			const at = fromWallClock(
				timing.tz,
				day.getUTCFullYear(),
				day.getUTCMonth() + 1,
				day.getUTCDate(),
				hour,
				minute,
			);
			const weekday = zonedParts(at, timing.tz).weekday;
			if (timing.repeat === "weekdays" && (weekday === 0 || weekday === 6)) continue;
			if (timing.repeat === "weekly" && weekday !== timing.weekday) continue;
			yield at;
		}
	})();
}

export function nextRun(timing: Timing, after: number): number | undefined {
	switch (timing.kind) {
		case "once":
			return timing.at > after ? timing.at : undefined;
		case "interval": {
			if (timing.anchoredAt > after) return timing.anchoredAt;
			const every = timing.everyMinutes * 60_000;
			return timing.anchoredAt + (Math.floor((after - timing.anchoredAt) / every) + 1) * every;
		}
		case "calendar":
			for (const at of calendarRuns(timing, after, 1)) if (at > after) return at;
			return undefined;
	}
}

export function latestRun(timing: Timing, at: number): number | undefined {
	switch (timing.kind) {
		case "once":
			return timing.at <= at ? timing.at : undefined;
		case "interval": {
			if (timing.anchoredAt > at) return undefined;
			const every = timing.everyMinutes * 60_000;
			return timing.anchoredAt + Math.floor((at - timing.anchoredAt) / every) * every;
		}
		case "calendar":
			for (const run of calendarRuns(timing, at, -1)) if (run <= at) return run;
			return undefined;
	}
}

export function validTimeZone(tz: string): boolean {
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: tz }).format();
		return true;
	} catch {
		return false;
	}
}
