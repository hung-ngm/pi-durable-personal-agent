import type { Harness, SignalResult, SignalToken, TaskId } from "@earendil-works/pi-durable";
import type { ChannelId } from "../channels/channel";

export type Actor =
	| { kind: "owner"; userId: string; via: ChannelId }
	| { kind: "system"; reason: "alarm" | "cron" };

export function signalAs<T>(
	actor: Actor,
	ownerId: string,
	harness: Harness,
	signal: { taskId: TaskId; token: SignalToken<T>; key: string; value: T },
	context: Parameters<Harness["signal"]>[4],
): Promise<SignalResult | "refused"> {
	if (actor.kind !== "owner" || ownerId === "" || actor.userId !== ownerId) return Promise.resolve("refused");
	return harness.signal(signal.taskId, signal.token, signal.key, signal.value, context);
}
