import { describe, expect, it } from "vitest";
import type { Timing } from "../../../../shared/contracts";
import { latestRun, nextRun } from "./timing";

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());

describe("routine timing", () => {
	const nineInNewYork: Timing = { kind: "calendar", repeat: "daily", time: "09:00", tz: "America/New_York" };

	it.each([
		["the day DST ends", nineInNewYork, "2026-10-31T14:00:00Z", "2026-11-01T14:00:00.000Z"],
		["the day after DST ends", nineInNewYork, "2026-11-01T15:00:00Z", "2026-11-02T14:00:00.000Z"],
		["the day DST starts", nineInNewYork, "2026-03-07T15:00:00Z", "2026-03-08T13:00:00.000Z"],
		[
			"a time a DST gap skips, an hour later",
			{ kind: "calendar", repeat: "daily", time: "02:30", tz: "America/New_York" },
			"2026-03-07T12:00:00Z",
			"2026-03-08T07:30:00.000Z",
		],
		[
			"a time a 30-minute DST gap skips, half an hour later",
			{ kind: "calendar", repeat: "daily", time: "02:15", tz: "Australia/Lord_Howe" },
			"2026-10-03T12:00:00Z",
			"2026-10-03T15:45:00.000Z",
		],
		[
			"a time the end of DST repeats in New York, the first one",
			{ kind: "calendar", repeat: "daily", time: "01:30", tz: "America/New_York" },
			"2026-10-31T12:00:00Z",
			"2026-11-01T05:30:00.000Z",
		],
		[
			"a time the end of DST repeats in London, the first one",
			{ kind: "calendar", repeat: "daily", time: "01:30", tz: "Europe/London" },
			"2026-10-24T12:00:00Z",
			"2026-10-25T00:30:00.000Z",
		],
		[
			"weekdays, from a Friday evening to Monday",
			{ kind: "calendar", repeat: "weekdays", time: "09:00", tz: "Asia/Ho_Chi_Minh" },
			"2026-11-27T12:00:00Z",
			"2026-11-30T02:00:00.000Z",
		],
		[
			"weekly, on the named weekday",
			{ kind: "calendar", repeat: "weekly", weekday: 3, time: "18:30", tz: "Europe/London" },
			"2026-11-25T19:00:00Z",
			"2026-12-02T18:30:00.000Z",
		],
		[
			"an interval, from its anchor and not from the last run",
			{ kind: "interval", anchoredAt: at("2026-09-01T12:00:00Z"), everyMinutes: 60 },
			"2026-09-01T13:07:00Z",
			"2026-09-01T14:00:00.000Z",
		],
		[
			"once, still ahead",
			{ kind: "once", at: at("2026-12-01T00:00:00Z") },
			"2026-11-30T00:00:00Z",
			"2026-12-01T00:00:00.000Z",
		],
		[
			"once, already past",
			{ kind: "once", at: at("2026-12-01T00:00:00Z") },
			"2026-12-01T00:00:00Z",
			undefined,
		],
	] as const)("finds the next run: %s", (_name, timing, after, expected) => {
		expect(iso(nextRun(timing as Timing, at(after)))).toBe(expected);
	});

	it.each([
		[
			"the latest elapsed interval",
			{ kind: "interval", anchoredAt: at("2026-09-01T13:00:00Z"), everyMinutes: 60 },
			"2026-09-08T13:30:00Z",
			"2026-09-08T13:00:00.000Z",
		],
		["the latest nine o'clock", nineInNewYork, "2026-11-25T13:00:00Z", "2026-11-24T14:00:00.000Z"],
		[
			"a once run that has passed",
			{ kind: "once", at: at("2026-12-01T00:00:00Z") },
			"2026-12-02T00:00:00Z",
			"2026-12-01T00:00:00.000Z",
		],
		[
			"nothing before an interval's anchor",
			{ kind: "interval", anchoredAt: at("2026-12-01T00:00:00Z"), everyMinutes: 5 },
			"2026-11-30T00:00:00Z",
			undefined,
		],
	] as const)("finds the latest run: %s", (_name, timing, when, expected) => {
		expect(iso(latestRun(timing as Timing, at(when)))).toBe(expected);
	});
});
