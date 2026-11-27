import type { AddVaultItem, VaultPayload } from "./parse";

export type { AddVaultItem, VaultPayload };
export type VaultKind = VaultPayload["kind"];

export type VaultItem = {
	id: string;
	name: string;
	kind: VaultKind;
	label: string;
	hint: string;
	origins: string[];
};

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

export type VaultSetup = { id: string; kind: VaultKind; name: string; label: string; origin: string };

export const handle = (name: string) => `{{vault:${name}}}`;
