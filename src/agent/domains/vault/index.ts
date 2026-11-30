import type { SetupFollowUpDeps } from "./setups";
import type { VaultToolDeps } from "./tools";

export { devTools } from "./dev-tools";
export { maskExtension } from "./hooks";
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
export { vaultTools } from "./tools";
export type { AddResult, AddVaultItem, Opened, VaultError } from "./types";
export { Vault } from "./vault";

export type VaultDeps = VaultToolDeps & SetupFollowUpDeps;
