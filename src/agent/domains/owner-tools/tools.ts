import { obj, str } from "@earendil-works/pi-schema";
import type { SendOutcome } from "#agent/core/reply";
import { appTool, text } from "#agent/core/tools";

export type OwnerToolsDeps = { sendToOwner(key: string, text: string): Promise<SendOutcome> };

export function ownerTools(deps: OwnerToolsDeps) {
	return [
		appTool({
			name: "send_message",
			modes: ["chat", "routine"],
			risk: "audit",
			description:
				"Send the owner a message on Telegram now. Use it to reach the owner outside this conversation.",
			parameters: obj({ text: str({ minLength: 1 }) }),
			async execute(args, api) {
				const sent = await deps.sendToOwner(`send_message:${api.taskId}`, args.text);
				return sent.kind === "sent" ? text("Sent.") : text(`Not sent: ${sent.reason}.`, true);
			},
		}),
	];
}
