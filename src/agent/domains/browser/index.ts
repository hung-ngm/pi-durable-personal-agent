import { hook, ToolTask } from "@earendil-works/pi-durable";
import type { DomainExtension } from "#agent/core/extension";
import { type RunBrowserDeps, runBrowserTools } from "./delegate";
import type { OperatorDeps } from "./operator/shared";
import { BROWSER_STATE_TOOLS, browserOperatorTools } from "./operator/tools";
import { COORDINATOR_RULES, OPERATOR_PERSONA } from "./prompts";

export { type BrowserModel, browserLiveView, stopBrowserTask } from "./delegate";
export { type BrowserImage, findImages, IMAGE_ID, imageReferences, MAX_REPLY_IMAGES } from "./images";
export { browserCards, listTaskSummaries } from "./tasks";

export type BrowserDeps = OperatorDeps & Omit<RunBrowserDeps, "operatorTools"> & { appUrl: string };

const browserStateTools = new Set(BROWSER_STATE_TOOLS);

export function browserExtension(deps: BrowserDeps & Pick<RunBrowserDeps, "operatorTools">): DomainExtension {
	return {
		name: "browser",
		tools: [...runBrowserTools(deps), ...browserOperatorTools(deps)],
		sections: {
			persona: ({ mode }) => (mode === "browser" ? OPERATOR_PERSONA : COORDINATOR_RULES(deps.appUrl)),
		},
		hooks: [
			hook(ToolTask, {
				afterTool: async (call) => {
					if (browserStateTools.has(call.name)) await deps.syncUi();
					return undefined;
				},
			}),
		],
	};
}
