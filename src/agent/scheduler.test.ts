import type { Wake } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { Scheduler } from "./scheduler";

const START = 1_000_000;
const HEARTBEAT = 30_000;

type State = { clock: number; alarm: number | null; wake: Wake; due: number | undefined; events: string[] };

function setup({
	wake = { active: false },
	due,
	budgetMs = 0,
}: {
	wake?: Wake;
	due?: number;
	budgetMs?: number;
} = {}) {
	const state: State = { clock: START, alarm: null, wake, due, events: [] };
	const scheduler = new Scheduler({
		storage: {
			getAlarm: async () => state.alarm,
			setAlarm: async (at) => {
				state.alarm = Number(at);
				state.events.push(`alarm +${state.alarm - state.clock}`);
			},
			deleteAlarm: async () => {
				state.alarm = null;
				state.events.push("no alarm");
			},
		},
		now: () => state.clock,
		harness: () => ({
			wake: () => state.wake,
			resume: () => {
				state.events.push("resume");
			},
		}),
		nextDueAt: async () => state.due,
		work: async () => {
			state.events.push("work");
		},
		budgetMs: () => budgetMs,
	});
	return { scheduler, state };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("Scheduler.arm", () => {
	it("clears the alarm when nothing is pending", async () => {
		const { scheduler, state } = setup();
		state.alarm = START + 5_000;

		await scheduler.arm();

		expect(state.alarm).toBeNull();
	});

	it("arms the earliest of the heartbeat, Pi's wake time and the next routine", async () => {
		const { scheduler, state } = setup({ wake: { active: true, at: START + 10_000 }, due: START + 5_000 });

		await scheduler.arm();
		expect(state.alarm).toBe(START + 5_000);

		state.due = undefined;
		await scheduler.arm();
		expect(state.alarm).toBe(START + 10_000);

		state.wake = { active: true };
		await scheduler.arm();
		expect(state.alarm).toBe(START + HEARTBEAT);
	});

	it("arms the heartbeat before work even when Pi is idle", async () => {
		const { scheduler, state } = setup();

		await scheduler.arm({ beforeWork: true });

		expect(state.alarm).toBe(START + HEARTBEAT);
	});

	it("arms from the wake it is given over the harness's own", async () => {
		const { scheduler, state } = setup();

		await scheduler.arm({ wake: { active: false, at: START + 7_000 } });

		expect(state.alarm).toBe(START + 7_000);
	});

	it("applies arms in the order they were called", async () => {
		const { scheduler, state } = setup();

		await Promise.all([scheduler.arm({ beforeWork: true }), scheduler.arm()]);

		expect(state.events).toEqual([`alarm +${HEARTBEAT}`, "no alarm"]);
	});
});

describe("Scheduler.retryOpenOnFailure", () => {
	it("sets a heartbeat alarm unless an earlier one is already set", async () => {
		const { scheduler, state } = setup();

		await scheduler.retryOpenOnFailure();
		expect(state.alarm).toBe(START + HEARTBEAT);

		state.alarm = START + 5_000;
		await scheduler.retryOpenOnFailure();
		expect(state.alarm).toBe(START + 5_000);

		state.alarm = START + 60_000;
		await scheduler.retryOpenOnFailure();
		expect(state.alarm).toBe(START + HEARTBEAT);
	});
});

describe("Scheduler.onAlarm", () => {
	it("runs due work between the heartbeat arm and the final arm", async () => {
		const { scheduler, state } = setup({ due: START + 3_600_000 });

		await scheduler.onAlarm();

		expect(state.events).toEqual([`alarm +${HEARTBEAT}`, "resume", "work", "alarm +3600000"]);
	});

	it("keeps the heartbeat armed when Pi is still busy at the end of the wait budget", async () => {
		const { scheduler, state } = setup({ wake: { active: true } });

		await scheduler.onAlarm();

		expect(state.events).toEqual([
			`alarm +${HEARTBEAT}`,
			"resume",
			"work",
			`alarm +${HEARTBEAT}`,
			`alarm +${HEARTBEAT}`,
		]);
	});

	it("stops waiting as soon as Pi goes idle", async () => {
		const { scheduler, state } = setup({ wake: { active: true }, budgetMs: 600_000 });

		const alarm = scheduler.onAlarm();
		await settle();
		state.wake = { active: false };
		scheduler.wakeChanged();
		await alarm;

		expect(state.alarm).toBeNull();
	});

	it("resumes Pi once its own wake time passes during the wait", async () => {
		const { scheduler, state } = setup({ wake: { active: true, at: START + 1_000 }, budgetMs: 600_000 });

		const alarm = scheduler.onAlarm();
		await settle();
		state.clock = START + 1_000;
		state.wake = { active: false };
		scheduler.wakeChanged();
		await alarm;

		expect(state.events.filter((event) => event === "resume")).toHaveLength(2);
	});

	it("does not wait twice when a second alarm fires during a wait", async () => {
		const { scheduler, state } = setup({ wake: { active: true }, budgetMs: 600_000 });

		const first = scheduler.onAlarm();
		await settle();
		await scheduler.onAlarm();
		expect(state.events.filter((event) => event === "work")).toHaveLength(2);

		state.wake = { active: false };
		scheduler.wakeChanged();
		await first;
		expect(state.alarm).toBeNull();
	});
});

describe("Scheduler.recoverLost", () => {
	it("runs the same work as an alarm without waiting on a busy Pi", async () => {
		const { scheduler, state } = setup({ wake: { active: true }, budgetMs: 600_000 });

		await scheduler.recoverLost();

		expect(state.events).toEqual([`alarm +${HEARTBEAT}`, "resume", "work", `alarm +${HEARTBEAT}`]);
	});
});
