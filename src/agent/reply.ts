import { defineTask, type EntryRecord, SubmissionSettled } from "@earendil-works/pi-durable";
import type { Channel } from "../channels/channel";
import { MESSAGE_ENTRY, type MessageEntryData } from "./intake";

export type RoutineRun = { routineId: string; scheduledAt: number };

export type ReplyInput = {
	requestId: string;
	content: string;
	chatId: string | null;
	entry?: MessageEntryData;
	routine?: RoutineRun;
};

type ReplyState =
	| { phase: "submit" }
	| { phase: "answer" }
	| { phase: "send"; chatId: string; chunks: string[]; next: number; inFlight: boolean };

type ReplyResult = { delivery: "sent" | "not_sent" | "rejected" | "outcome_unknown"; detail?: string };

const SETTLED = "settled";

export type RoutineSettled = (run: RoutineRun, succeeded: boolean) => Promise<void>;

export function replyTask(channel: Channel, routineSettled: RoutineSettled) {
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
						...(entry === undefined ? {} : { entry: { kind: MESSAGE_ENTRY, data: entry } }),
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
				const chunks = split(text === "" ? "(no answer)" : text, channel.limits.maxTextLength);
				await runtime.commit(
					() => ({
						status: "running",
						checkpoint: { phase: "send", chatId, chunks, next: 0, inFlight: false },
					}),
					context,
				);
			},
			send: async (task, runtime, context) => {
				const { chatId, chunks, next, inFlight } = task.state.checkpoint;
				const done = (result: ReplyResult) =>
					runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result } }), context);
				if (inFlight)
					return done({ delivery: "outcome_unknown", detail: `chunk ${next} of ${chunks.length}` });
				await runtime.commit(
					() => ({ status: "running", checkpoint: { phase: "send", chatId, chunks, next, inFlight: true } }),
					context,
				);
				const result = await channel.send(chatId, chunks[next] ?? "");
				switch (result.kind) {
					case "sent": {
						if (next + 1 === chunks.length) return done({ delivery: "sent" });
						return runtime.sleepUntil(
							runtime.now() + gapMs,
							{ phase: "send", chatId, chunks, next: next + 1, inFlight: false },
							context,
						);
					}
					case "retry":
						return runtime.sleepUntil(
							runtime.now() + result.afterSeconds * 1000,
							{ phase: "send", chatId, chunks, next, inFlight: false },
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
