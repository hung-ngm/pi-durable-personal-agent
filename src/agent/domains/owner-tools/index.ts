import type { DomainExtension } from "#agent/core/extension";
import { type OwnerToolsDeps, ownerTools } from "./tools";

export type { OwnerToolsDeps } from "./tools";

export function ownerToolsExtension(deps: OwnerToolsDeps): DomainExtension {
	return { name: "owner-tools", tools: ownerTools(deps) };
}
