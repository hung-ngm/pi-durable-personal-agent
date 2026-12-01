import type { DomainExtension } from "#agent/core/extension";
import { allowedHosts } from "./hosts";
import { sandboxRules } from "./prompt";
import { type SandboxDeps, sandboxTools } from "./tools";

export { type DeniedHosts, deniedHosts, egress } from "./egress";
export { type Host, listHosts, parseHost, removeHost } from "./hosts";
export { hidePreviewTokens, openPorts, type PreviewTarget, previewTarget } from "./ports";
export { listSessions, reconcileSessions } from "./sessions";
export type { SandboxDeps } from "./tools";

export function sandboxExtension(deps: SandboxDeps): DomainExtension {
	return {
		name: "sandbox",
		tools: sandboxTools(deps),
		sections: { sandbox: async () => sandboxRules([...(await allowedHosts(deps.db))], deps.previewDomain) },
	};
}
