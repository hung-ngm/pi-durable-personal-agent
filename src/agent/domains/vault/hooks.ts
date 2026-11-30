import type { JsonValue } from "@earendil-works/chord/json";
import { defineExtension, hook, type ToolExecutionResult, ToolTask } from "@earendil-works/pi-durable";
import type { Mask } from "./mask";

function maskJson(value: JsonValue, mask: Mask): JsonValue {
	if (typeof value === "string") return mask(value);
	if (Array.isArray(value)) return value.map((item) => maskJson(item, mask));
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [mask(key), maskJson(item, mask)]));
}

function maskResult(result: ToolExecutionResult, mask: Mask): ToolExecutionResult {
	return {
		...result,
		...(result.output === undefined
			? {}
			: {
					output: result.output.map((part) =>
						part.type === "text" ? { ...part, text: mask(part.text) } : part,
					),
				}),
		...(result.structuredOutput === undefined
			? {}
			: { structuredOutput: maskJson(result.structuredOutput, mask) }),
		...(result.details === undefined ? {} : { details: maskJson(result.details, mask) }),
		...(result.diagnostics === undefined
			? {}
			: { diagnostics: result.diagnostics.map((note) => ({ ...note, message: mask(note.message) })) }),
	};
}

export function maskExtension(mask: Mask) {
	return defineExtension({
		name: "vault-mask",
		hooks: [hook(ToolTask, { afterTool: (_call, result) => maskResult(result, mask) })],
	});
}
