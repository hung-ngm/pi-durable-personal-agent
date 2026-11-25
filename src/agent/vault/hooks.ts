import type { JsonValue } from "@earendil-works/chord/json";
import {
	defineExtension,
	hook,
	type ToolExecutionApi,
	type ToolExecutionResult,
	type ToolRegistration,
	ToolTask,
	type Wrap,
} from "@earendil-works/pi-durable";
import type { Mask } from "./mask";

function maskJson(value: JsonValue, mask: Mask): JsonValue {
	if (typeof value === "string") return mask(value);
	if (Array.isArray(value)) return value.map((item) => maskJson(item, mask));
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, maskJson(item, mask)]));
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

function maskedApi<D extends JsonValue, C extends JsonValue>(
	api: ToolExecutionApi<D, C>,
	mask: Mask,
): ToolExecutionApi<D, C> {
	const decoder = new TextDecoder();
	return new Proxy(api, {
		get(target, property) {
			if (property === "outputWindow") return undefined;
			if (property === "output")
				return (chunk: string | Uint8Array, skipped?: Parameters<typeof api.output>[1]) =>
					target.output(mask(typeof chunk === "string" ? chunk : decoder.decode(chunk)), skipped);
			const value: unknown = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

export function maskExtension(mask: Mask, toolNames: readonly string[]) {
	const wraps: Wrap[] = toolNames.map((name) => ({
		tool: name,
		wrap: (tool: ToolRegistration): ToolRegistration => ({
			...tool,
			execute: (args, api, context) => tool.execute(args, maskedApi(api, mask), context),
		}),
	}));
	return defineExtension({
		name: "vault-mask",
		wraps,
		hooks: [hook(ToolTask, { afterTool: (_call, result) => maskResult(result, mask) })],
	});
}
