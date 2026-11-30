import type { JsonValue } from "@earendil-works/chord/json";
import { defineTool, type ToolExecutionResult, type ToolRegistration } from "@earendil-works/pi-durable";
import type { Mode } from "./modes";

export type Risk = "approve" | "audit";

export type ToolRisk = "none" | Risk;

export type ToolMeta = { modes: readonly [Mode, ...Mode[]]; risk: ToolRisk };

export type AppTool = ToolMeta & { tool: ToolRegistration };

export function appTool<P extends object, D extends JsonValue = JsonValue, C extends JsonValue = JsonValue>({
	modes,
	risk,
	...tool
}: ToolRegistration<P, D, C> & ToolMeta): AppTool {
	return { modes, risk, tool: defineTool(tool) };
}

export function toolManifest(entries: readonly AppTool[]) {
	const byName = new Map<string, AppTool>();
	for (const entry of entries) {
		if (byName.has(entry.tool.name)) throw new Error(`Tool ${entry.tool.name} is registered twice`);
		byName.set(entry.tool.name, entry);
	}
	return {
		tools: entries.map((entry) => entry.tool),
		inMode: (mode: Mode) => entries.filter((entry) => entry.modes.includes(mode)).map((entry) => entry.tool),
		riskOf: (name: string): Risk | undefined => {
			const risk = byName.get(name)?.risk;
			return risk === "none" ? undefined : risk;
		},
	};
}

export function text(message: string, isError = false): ToolExecutionResult {
	return { output: [{ type: "text", text: message }], ...(isError ? { isError } : {}) };
}
