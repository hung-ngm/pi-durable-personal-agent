import type { Wake } from "@earendil-works/pi-durable";

/** How soon an active Harness is checked again, so work that a dead instance left behind still finishes. */
export const HEARTBEAT_MS = 60_000;

export function nextAlarm(now: number, wake: Wake, routineDueAt: number | undefined): number | undefined {
	const candidates = [wake.active ? now + HEARTBEAT_MS : undefined, wake.at, routineDueAt].filter(
		(at): at is number => at !== undefined,
	);
	return candidates.length === 0 ? undefined : Math.min(...candidates);
}
