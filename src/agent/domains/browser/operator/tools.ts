import { computerTool } from "./computer";
import { imageTool } from "./image";
import { lifecycleTools } from "./lifecycle";
import { refTools } from "./ref";
import type { OperatorDeps } from "./shared";
import { vaultFillTool } from "./vault-fill";

export const BROWSER_STATE_TOOLS = [
	"manage_browsers",
	"playwright_execute",
	"browser_snapshot",
	"browser_act",
	"computer_action",
	"fill_from_vault",
	"capture_browser_image",
	"complete_browser_task",
];

export function browserOperatorTools(deps: OperatorDeps) {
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
