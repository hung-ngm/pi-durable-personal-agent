import { obj, str } from "@earendil-works/pi-schema";
import { appTool, text } from "../../core/tools";
import type { AgentDeps } from "../../tool-kit";

export function ownerTools(deps: Pick<AgentDeps, "sendToOwner">) {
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
