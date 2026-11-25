import type { ToolExecutionResult } from "@earendil-works/pi-durable";

export function text(message: string, isError = false): ToolExecutionResult {
	return { output: [{ type: "text", text: message }], ...(isError ? { isError } : {}) };
}
