import { defineExtension, hook, ToolTask } from "@earendil-works/pi-durable";

export function toolTiming() {
	const started = new Map<number, number>();
	return defineExtension({
		name: "tool-timing",
		hooks: [
			hook(ToolTask, {
				beforeTool: (_call, api) => {
					started.set(api.taskId, performance.now());
					return undefined;
				},
				afterTool: (call, _result, api) => {
					const at = started.get(api.taskId);
					started.delete(api.taskId);
					if (at !== undefined)
						console.log(JSON.stringify({ tool: call.name, ms: Math.round(performance.now() - at) }));
					return undefined;
				},
			}),
		],
	});
}
