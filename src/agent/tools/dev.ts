import { defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { text } from "./result";

export function devTools() {
	return [
		defineTool({
			name: "dev_risky_echo",
			description:
				"Development only. Echo the text back. It is marked risky, so the owner must approve each call.",
			parameters: obj({ text: str({ minLength: 1 }) }),
			async execute(args) {
				return text(`Echo: ${args.text}`);
			},
		}),
	];
}
