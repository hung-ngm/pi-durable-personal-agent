import type { DomainExtension } from "#agent/core/extension";
import { type WebDeps, webTools } from "./tools";

export type { WebDeps } from "./tools";

export function webExtension(deps: WebDeps): DomainExtension {
	return { name: "web", tools: webTools(deps) };
}
