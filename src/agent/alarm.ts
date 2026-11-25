import type { Wake } from "@earendil-works/pi-durable";

/** How soon an active Harness is checked again, so work that a dead instance left behind still finishes. */
export const HEARTBEAT_MS = 60_000;

/** When the alarm should fire: the earliest of Pi's next sleep and, while work can run, a recovery heartbeat. */
export function nextAlarm(now: number, wake: Wake): number | undefined {
	const heartbeat = wake.active ? now + HEARTBEAT_MS : undefined;
	if (heartbeat === undefined) return wake.at;
	return wake.at === undefined ? heartbeat : Math.min(heartbeat, wake.at);
}
