import { type Channel, deliveryOutcome } from "../channels/channel";
import type { Effects } from "./core/effects";
import type { SendOutcome } from "./tool-kit";

export type DeliveryDeps = {
	ownerChat(): Promise<string | null>;
	channel: Channel;
	effects: Effects;
	mask(text: string): string;
};

export async function sendToOwner(deps: DeliveryDeps, key: string, text: string): Promise<SendOutcome> {
	const chatId = await deps.ownerChat();
	if (chatId === null) return { kind: "not_sent", reason: "telegram_not_linked" };
	const telegram = deps.channel;
	const chunks = telegram.chunk(deps.mask(text));
	for (const [index, chunk] of chunks.entries()) {
		const part = chunks.length === 1 ? "" : `part ${index + 1} of ${chunks.length}: `;
		const effect = await deps.effects.run(
			{
				key: index === 0 ? key : `${key}:${index}`,
				action: "telegram_send",
				detail: `${part}message to the owner`,
			},
			() => telegram.send(chatId, chunk),
			deliveryOutcome,
		);
		if (!effect.ran) {
			if (effect.status === "succeeded") continue;
			return { kind: "not_sent", reason: `${part}the send was already ${effect.status}` };
		}
		const result = effect.value;
		if (result.kind === "sent") continue;
		if (result.kind === "retry")
			return {
				kind: "not_sent",
				reason: `${part}Telegram is rate limiting; try again in ${result.afterSeconds} s`,
			};
		return { kind: "not_sent", reason: `${part}${result.detail}` };
	}
	return { kind: "sent" };
}
