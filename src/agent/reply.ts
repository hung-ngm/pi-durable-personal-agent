import { defineTask, type EntryRecord, SubmissionSettled } from "@earendil-works/pi-durable";
import type { Channel } from "../channels/channel";
import { type InboundId, MESSAGE_ENTRY, type MessageEntryData } from "./intake";

type ReplyInput = { inbound: InboundId; chatId: string; content: string };

type ReplyState =
	| { phase: "submit" }
	| { phase: "answer" }
	| { phase: "send"; chunks: string[]; next: number; inFlight: boolean };

type ReplyResult = { delivery: "sent" | "rejected" | "outcome_unknown"; detail?: string };

const SETTLED = "settled";

export function replyTask(channel: Channel) {
	const gapMs = 1000 / channel.limits.perChatPerSecond;
	return defineTask<ReplyInput, ReplyState, ReplyResult>({
		name: `app.reply.${channel.id}`,
		version: 1,
		initial: () => ({ phase: "submit" }),
		phases: {
			submit: async (task, runtime, context) => {
				const conversation = await runtime.conversation(runtime.conversationId, context);
				if (conversation === undefined) throw new Error("Reply conversation is gone");
				const data: MessageEntryData = { inbound: task.input.inbound, channel: channel.id };
				await runtime.commit(async (tx) => {
					await conversation.submit(tx, {
						type: "input",
						content: task.input.content,
						requestId: task.input.inbound,
						notify: { taskId: task.id, key: SETTLED },
						entry: { kind: MESSAGE_ENTRY, data },
					});
					return {
						status: "sleeping",
						signals: [SubmissionSettled.key(SETTLED)],
						checkpoint: { phase: "answer" },
					};
				}, context);
			},
			answer: async (_task, runtime, context) => {
				const settled = await runtime.readSignal(SubmissionSettled, SETTLED, context);
				if (settled === undefined || !("value" in settled))
					throw new Error("Woke without a settled submission");
				const record = settled.value;
				const text =
					record.status === "unanswered"
						? `I could not answer that (${record.reason}).`
						: record.answer === undefined
							? ""
							: answerText(await runtime.entry(record.answer, context));
				const chunks = split(text === "" ? "(no answer)" : text, channel.limits.maxTextLength);
				await runtime.commit(
					() => ({ status: "running", checkpoint: { phase: "send", chunks, next: 0, inFlight: false } }),
					context,
				);
			},
			send: async (task, runtime, context) => {
				const { chunks, next, inFlight } = task.state.checkpoint;
				const done = (result: ReplyResult) =>
					runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result } }), context);
				if (inFlight)
					return done({ delivery: "outcome_unknown", detail: `chunk ${next} of ${chunks.length}` });
				await runtime.commit(
					() => ({ status: "running", checkpoint: { phase: "send", chunks, next, inFlight: true } }),
					context,
				);
				const result = await channel.send(task.input.chatId, chunks[next] ?? "");
				switch (result.kind) {
					case "sent": {
						if (next + 1 === chunks.length) return done({ delivery: "sent" });
						return runtime.sleepUntil(
							runtime.now() + gapMs,
							{ phase: "send", chunks, next: next + 1, inFlight: false },
							context,
						);
					}
					case "retry":
						return runtime.sleepUntil(
							runtime.now() + result.afterSeconds * 1000,
							{ phase: "send", chunks, next, inFlight: false },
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
