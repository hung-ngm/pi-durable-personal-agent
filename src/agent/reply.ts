import type { JsonValue } from "@earendil-works/chord/json";
import { defineTask, type EntryRecord, SubmissionSettled } from "@earendil-works/pi-durable";
import type { Channel, ReplyImage, SendResult } from "../channels/channel";
import type { AuditStart, Settled } from "./audit";
import { type BrowserImage, imageReferences, MAX_REPLY_IMAGES } from "./browser/images";
import { MESSAGE_ENTRY, type MessageEntryData } from "./intake";

export type RoutineRun = { routineId: string; scheduledAt: number };

export type ReplyInput = {
	requestId: string;
	content: string;
	chatId: string | null;
	entry?: MessageEntryData | { kind: string; data: JsonValue };
	routine?: RoutineRun;
};

type ReplyState =
	| { phase: "submit" }
	| { phase: "answer" }
	| {
			phase: "send";
			chatId: string;
			chunks: string[];
			images?: BrowserImage[];
			next: number;
			inFlight: boolean;
			attempt?: number;
	  };

type ReplyResult = { delivery: "sent" | "not_sent" | "rejected" | "outcome_unknown"; detail?: string };

const SETTLED = "settled";

export type RoutineSettled = (run: RoutineRun, succeeded: boolean) => Promise<void>;

export type ReplyMedia = {
	find(ids: readonly string[]): Promise<BrowserImage[]>;
	load(image: BrowserImage): Promise<ReplyImage | null>;
};

export type SendAudit = {
	start(entry: Omit<AuditStart, "startedAt">): Promise<unknown>;
	settle(key: string, status: Settled, outcome: string | null): Promise<void>;
};

const SETTLED_SEND: Record<SendResult["kind"], Settled> = {
	sent: "succeeded",
	retry: "failed",
	rejected: "failed",
	unknown: "outcome_unknown",
};

function sendOutcome(result: SendResult): string | null {
	if (result.kind === "sent") return null;
	return result.kind === "retry" ? `rate limited, retry after ${result.afterSeconds} s` : result.detail;
}

export function replyTask(
	channel: Channel,
	audit: SendAudit,
	routineSettled: RoutineSettled,
	mask: (text: string) => string,
	media: ReplyMedia,
) {
	const gapMs = 1000 / channel.limits.perChatPerSecond;
	return defineTask<ReplyInput, ReplyState, ReplyResult>({
		name: `app.reply.${channel.id}`,
		version: 2,
		initial: () => ({ phase: "submit" }),
		phases: {
			submit: async (task, runtime, context) => {
				const conversation = await runtime.conversation(runtime.conversationId, context);
				if (conversation === undefined) throw new Error("Reply conversation is gone");
				const { requestId, content, entry } = task.input;
				await runtime.commit(async (tx) => {
					await conversation.submit(tx, {
						type: "input",
						content,
						requestId,
						notify: { taskId: task.id, key: SETTLED },
						...(entry === undefined
							? {}
							: { entry: "kind" in entry ? entry : { kind: MESSAGE_ENTRY, data: entry } }),
					});
					return {
						status: "sleeping",
						signals: [SubmissionSettled.key(SETTLED)],
						checkpoint: { phase: "answer" },
					};
				}, context);
			},
			answer: async (task, runtime, context) => {
				const settled = await runtime.readSignal(SubmissionSettled, SETTLED, context);
				if (settled === undefined || !("value" in settled))
					throw new Error("Woke without a settled submission");
				const record = settled.value;
				if (task.input.routine !== undefined)
					await routineSettled(task.input.routine, record.status !== "unanswered");
				const { chatId } = task.input;
				if (chatId === null)
					return runtime.commit(
						() => ({
							status: "terminal",
							outcome: { status: "completed", result: { delivery: "not_sent" } },
						}),
						context,
					);
				const text =
					record.status === "unanswered"
						? `I could not answer that (${record.reason}).`
						: record.answer === undefined
							? ""
							: answerText(await runtime.entry(record.answer, context));
				const masked = text === "" ? "" : mask(text);
				const parsed = channel.sendImages === undefined ? { text: masked, ids: [] } : imageReferences(masked);
				const images = (await media.find(parsed.ids)).slice(0, MAX_REPLY_IMAGES);
				const chunks =
					parsed.text === "" && images.length > 0
						? []
						: split(parsed.text === "" ? "(no answer)" : parsed.text, channel.limits.maxTextLength);
				await runtime.commit(
					() => ({
						status: "running",
						checkpoint: { phase: "send", chatId, chunks, images, next: 0, inFlight: false },
					}),
					context,
				);
			},
			send: async (task, runtime, context) => {
				const { chatId, chunks, images = [], next, inFlight, attempt = 0 } = task.state.checkpoint;
				const steps = chunks.length + (images.length > 0 ? 1 : 0);
				const key = `reply:${task.id}:${next}:${attempt}`;
				const done = (result: ReplyResult) =>
					runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result } }), context);
				if (inFlight) {
					await audit.settle(key, "outcome_unknown", "the Durable Object restarted during the send");
					return done({ delivery: "outcome_unknown", detail: `step ${next} of ${steps}` });
				}
				await audit.start({
					key,
					action: `${channel.id}_send`,
					detail: `reply ${task.input.requestId}, ${next < chunks.length ? "chunk" : "images"} ${next + 1} of ${steps}`,
				});
				await runtime.commit(
					() => ({
						status: "running",
						checkpoint: { phase: "send", chatId, chunks, images, next, inFlight: true, attempt },
					}),
					context,
				);
				const result =
					next < chunks.length
						? await channel.send(chatId, chunks[next] ?? "")
						: await sendImages(channel, media, chatId, images);
				await audit.settle(key, SETTLED_SEND[result.kind], sendOutcome(result));
				switch (result.kind) {
					case "sent": {
						if (next + 1 === steps) return done({ delivery: "sent" });
						return runtime.sleepUntil(
							runtime.now() + gapMs,
							{ phase: "send", chatId, chunks, images, next: next + 1, inFlight: false },
							context,
						);
					}
					case "retry":
						return runtime.sleepUntil(
							runtime.now() + result.afterSeconds * 1000,
							{ phase: "send", chatId, chunks, images, next, inFlight: false, attempt: attempt + 1 },
							context,
						);
					case "rejected":
						return done({ delivery: "rejected", detail: result.detail });
					case "unknown":
						return done({ delivery: "outcome_unknown", detail: result.detail });
				}
			},
		},
		abort: (_task, runtime, context) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
	});
}

async function sendImages(
	channel: Channel,
	media: ReplyMedia,
	chatId: string,
	images: readonly BrowserImage[],
): Promise<SendResult> {
	const loaded = (await Promise.all(images.map((image) => media.load(image)))).filter(
		(image): image is ReplyImage => image !== null,
	);
	if (loaded.length === 0 || channel.sendImages === undefined) return { kind: "sent" };
	return channel.sendImages(chatId, loaded);
}

function answerText(entry: EntryRecord | undefined): string {
	return (entry?.model ?? [])
		.flatMap((message) =>
			message.role === "assistant"
				? message.content.flatMap((block) => (block.type === "text" ? [block.text] : []))
				: [],
		)
		.join("")
		.trim();
}

function split(text: string, size: number): string[] {
	const chunks: string[] = [];
	for (let start = 0; start < text.length; start += size) chunks.push(text.slice(start, start + size));
	return chunks;
}

export type ReplyTask = ReturnType<typeof replyTask>;
