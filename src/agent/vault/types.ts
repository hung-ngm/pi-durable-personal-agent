import type { VaultItem } from "../../../shared/contracts";
import type { AddVaultItem, VaultPayload } from "./parse";

export type { VaultItem, VaultKind, VaultSetup } from "../../../shared/contracts";
export type { AddVaultItem, VaultPayload };

export type AddResult =
	| { ok: true; item: VaultItem; created: boolean }
	| { ok: false; status: 400 | 409 | 503; error: string };

export type SinkKind = "browser" | "sandbox" | "dev";

export type Sink = { kind: SinkKind; origin: string };

export type CardSecret = Pick<
	Extract<VaultPayload, { kind: "card" }>,
	"number" | "code" | "expMonth" | "expYear"
>;

export type Secrets = { values: readonly string[]; card?: CardSecret };

export const handle = (name: string) => `{{vault:${name}}}`;
