import type { VaultItem, VaultPayload } from "../../../shared/contracts";
import type { AddVaultItem } from "./parse";

export type { AddVaultItem };

export type VaultError = "locked" | "conflict" | "invalid";

export type AddResult =
	| { ok: true; item: VaultItem; created: boolean }
	| { ok: false; code: VaultError; error: string };

export type SinkKind = "browser" | "sandbox" | "dev";

export type Sink = { kind: SinkKind; origin: string };

export type CardSecret = Pick<
	Extract<VaultPayload, { kind: "card" }>,
	"number" | "code" | "expMonth" | "expYear"
>;

export type Secrets = { values: readonly string[]; card?: CardSecret };
