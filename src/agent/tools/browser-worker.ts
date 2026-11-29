import { computerTool } from "./browser-computer";
import { imageTool } from "./browser-image";
import { lifecycleTools } from "./browser-lifecycle";
import { refTools } from "./browser-ref";
import type { BrowserDeps } from "./browser-shared";
import { vaultFillTool } from "./browser-vault";

export const BROWSER_STATE_TOOLS = [
	"manage_browsers",
	"playwright_execute",
	"browser_snapshot",
	"browser_text",
	"browser_find",
	"browser_wait_for",
	"browser_act",
	"computer_action",
	"fill_from_vault",
	"capture_browser_image",
	"complete_browser_task",
];

export function browserWorkerTools(deps: BrowserDeps) {
	const lifecycle = lifecycleTools(deps);
	return [
		lifecycle.manage,
		lifecycle.execute,
		...refTools(deps),
		computerTool(deps),
		vaultFillTool(deps),
		imageTool(deps),
		lifecycle.approval,
		lifecycle.complete,
	];
}
