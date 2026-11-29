import type { JsonValue } from "@earendil-works/chord/json";
import { defineSignal } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import type { AgentDeps } from "../harness";
import { closeQuestion, openQuestion, QUESTION_TTL_MS } from "../routines/questions";
import { routineForConversation } from "../routines/routines";
import { appTool } from "./manifest";
import { text } from "./result";

export const Answer = defineSignal({ name: "app.answer", version: 1, schema: obj({ text: str() }) });

const AskParameters = obj({ question: str() });

export function ownerTools(deps: AgentDeps) {
	return [
		appTool<typeof AskParameters, JsonValue, { questionId: string }>({
			name: "ask_user",
			modes: ["chat", "routine"],
			risk: "none",
			description:
				"In a scheduled run, ask the owner a question on Telegram and wait up to an hour for the answer. In chat, ask in your reply instead.",
			parameters: AskParameters,
			async execute({ question }, api, context) {
				if (api.checkpoint === undefined) {
					if ((await routineForConversation(deps.db, api.conversationId)) === undefined)
						return text("Only a scheduled run can use ask_user. Ask in your reply.", true);
					const questionId = await api.memo("question", crypto.randomUUID(), context);
					const askedAt = await api.memo("askedAt", deps.now(), context);
					const until = await api.memo("until", askedAt + QUESTION_TTL_MS, context);
					await openQuestion(deps.db, {
						id: questionId,
						taskId: api.taskId,
						text: question,
						askedAt,
						expiresAt: until,
					});
					const sent = await deps.sendToOwner(
						`ask_user:${questionId}`,
						`${question}\n\n(Reply here to answer. I will wait one hour.)`,
					);
					if (sent !== "sent") {
						await closeQuestion(deps.db, questionId);
						return text(`Could not reach the owner: ${sent}.`, true);
					}
					return { sleep: { signals: [Answer.key(questionId)], until, checkpoint: { questionId } } };
				}
				const { questionId } = api.checkpoint;
				await closeQuestion(deps.db, questionId);
				const state = await api.readSignal(Answer, questionId, context);
				if (state !== undefined && "value" in state) return text(`The owner answered: ${state.value.text}`);
				return text("The owner did not answer within an hour.", true);
			},
			async cancel(_args, api, context) {
				const questionId = await api.memo<string>("question", context);
				if (questionId !== undefined) await closeQuestion(deps.db, questionId);
			},
		}),
		appTool({
			name: "send_message",
			modes: ["chat", "routine"],
			risk: "audit",
			description:
				"Send the owner a message on Telegram now. Use it to reach the owner outside this conversation.",
			parameters: obj({ text: str({ minLength: 1 }) }),
			async execute(args, api) {
				const sent = await deps.sendToOwner(`send_message:${api.taskId}`, args.text);
				return sent === "sent" ? text("Sent.") : text(`Not sent: ${sent}.`, true);
			},
		}),
	];
}
