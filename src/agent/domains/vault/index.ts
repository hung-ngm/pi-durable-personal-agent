import type { DomainExtension } from "#agent/core/extension";
import { devTools } from "./dev-tools";
import { maskHook } from "./hooks";
import type { SetupFollowUpDeps } from "./setups";
import { type VaultToolDeps, vaultTools } from "./tools";

export type { Mask } from "./mask";
export { canonicalOrigin, NAME_PATTERN, parseAddVaultItem } from "./parse";
export {
	dismissSetup,
	type FollowUp,
	pendingSetup,
	pendingSetups,
	setupDismissed,
	setupSaved,
} from "./setups";
export type { AddResult, AddVaultItem, Opened, VaultError } from "./types";
export { Vault } from "./vault";

export type VaultDeps = VaultToolDeps & SetupFollowUpDeps;

export function vaultExtension(deps: VaultToolDeps): DomainExtension {
	return { name: "vault", tools: vaultTools(deps), hooks: [maskHook(deps.vault.mask)] };
}

export function devToolsExtension(deps: VaultToolDeps): DomainExtension {
	deps.vault.allowDevSink();
	return { name: "dev-tools", tools: devTools(deps) };
}
