import { defineExtension, hook, ToolTask } from "@earendil-works/pi-durable";

export function browserCardsExtension(
	deps: { browserChanged(): Promise<void> },
	workerTools: readonly string[],
) {
	const names = new Set(workerTools);
	return defineExtension({
		name: "browser-cards",
		hooks: [
			hook(ToolTask, {
				afterTool: async (call) => {
					if (names.has(call.name)) await deps.browserChanged();
					return undefined;
				},
			}),
		],
	});
}
