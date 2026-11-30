export type Timing =
	| { kind: "once"; at: number }
	| { kind: "interval"; anchoredAt: number; everyMinutes: number }
	| { kind: "calendar"; repeat: "daily" | "weekdays"; time: string; tz: string }
	| { kind: "calendar"; repeat: "weekly"; weekday: number; time: string; tz: string };

export type MissedRunRule = "skip" | "run_once";

export type RoutineStatus = "active" | "paused" | "done";

export type Routine = {
	id: string;
	title: string;
	instruction: string;
	timing: Timing;
	missed: MissedRunRule;
	status: RoutineStatus;
	nextRunAt: number | null;
	failures: number;
};
