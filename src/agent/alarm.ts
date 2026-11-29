import type { Wake } from "@earendil-works/pi-durable";

export const HEARTBEAT_MS = 30_000;
export const WAIT_BUDGET_MS = 10 * 60_000;

export function nextAlarm(now: number, wake: Wake, routineDueAt: number | undefined): number | undefined {
	const candidates = [wake.active ? now + HEARTBEAT_MS : undefined, wake.at, routineDueAt].filter(
		(at): at is number => at !== undefined,
	);
	return candidates.length === 0 ? undefined : Math.min(...candidates);
}
