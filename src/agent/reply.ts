import type { JsonValue } from "@earendil-works/chord/json";
import { defineTask, type EntryRecord, SubmissionSettled } from "@earendil-works/pi-durable";
import type { Channel, ReplyImage, SendResult } from "../channels/channel";
import { deliveryOutcome, type Effects } from "./audit";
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
			attempt?: number;
			answered?: boolean;
	  };

type ReplyResult = { delivery: "sent" | "not_sent" | "rejected" | "outcome_unknown"; detail?: string };

const SETTLED = "settled";
export const MAX_RETRIES = 5;
const UNKNOWN_NOTICE =
	"My last reply may not have reached you: the send was cut off before it was confirmed, and I did not send it again.";

export type RoutineSettled = (run: RoutineRun, succeeded: boolean) => Promise<void>;

export type ReplyMedia = {
	find(ids: readonly string[]): Promise<BrowserImage[]>;
	load(image: BrowserImage): Promise<ReplyImage | null>;
};

export function replyTask(
	channel: Channel,
	effects: Effects,
	routineSettled: RoutineSettled,
	mask: (text: string) => string,
	media: ReplyMedia,
) {
	const gapMs = 1000 / channel.limits.perChatPerSecond;
	const settle = async ({ routine }: ReplyInput, succeeded: boolean) => {
		if (routine !== undefined) await routineSettled(routine, succeeded);
	};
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
				const answered = record.status !== "unanswered";
				const { chatId } = task.input;
				if (chatId === null) {
					await settle(task.input, answered);
					return runtime.commit(
						() => ({
							status: "terminal",
							outcome: { status: "completed", result: { delivery: "not_sent" } },
						}),
						context,
					);
				}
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
						: channel.chunk(parsed.text === "" ? "(no answer)" : parsed.text);
				await runtime.commit(
					() => ({
						status: "running",
						checkpoint: { phase: "send", chatId, chunks, images, next: 0, answered },
					}),
					context,
				);
			},
			send: async (task, runtime, context) => {
				const { chatId, chunks, images = [], next, attempt = 0, answered = true } = task.state.checkpoint;
				const steps = chunks.length + (images.length > 0 ? 1 : 0);
				const done = async (result: ReplyResult) => {
					await settle(task.input, answered && result.delivery === "sent");
					return runtime.commit(
						() => ({ status: "terminal", outcome: { status: "completed", result } }),
						context,
					);
				};
				if (steps === 0) return done({ delivery: "sent" });
				const effect = await effects.run(
					{
						key: `reply:${task.id}:${next}:${attempt}`,
						action: `${channel.id}_send`,
						detail: `reply ${task.input.requestId}, ${next < chunks.length ? "chunk" : "images"} ${next + 1} of ${steps}`,
					},
					() =>
						next < chunks.length
							? channel.send(chatId, chunks[next] ?? "")
							: sendImages(channel, media, chatId, images),
					deliveryOutcome,
				);
				const result: SendResult = effect.ran
					? effect.value
					: effect.status === "succeeded"
						? { kind: "sent" }
						: { kind: "unknown", detail: `step ${next + 1} of ${steps} was already ${effect.status}` };
				switch (result.kind) {
					case "sent": {
						if (next + 1 === steps) return done({ delivery: "sent" });
						return runtime.sleepUntil(
							runtime.now() + gapMs,
							{ phase: "send", chatId, chunks, images, next: next + 1, answered },
							context,
						);
					}
					case "retry":
						if (attempt >= MAX_RETRIES)
							return done({ delivery: "not_sent", detail: `rate limited ${attempt + 1} times` });
						return runtime.sleepUntil(
							runtime.now() + result.afterSeconds * 1000,
							{ phase: "send", chatId, chunks, images, next, attempt: attempt + 1, answered },
							context,
						);
					case "rejected":
						return done({ delivery: "rejected", detail: result.detail });
					case "unknown":
						await effects.run(
							{
								key: `reply-unknown:${task.id}`,
								action: `${channel.id}_send`,
								detail: `notice that reply ${task.input.requestId} may not have arrived`,
							},
							() => channel.send(chatId, UNKNOWN_NOTICE),
							deliveryOutcome,
						);
						return done({ delivery: "outcome_unknown", detail: result.detail });
				}
			},
		},
		abort: async (task, runtime, context) => {
			await settle(task.input, false);
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
		},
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

export type ReplyTask = ReturnType<typeof replyTask>;
