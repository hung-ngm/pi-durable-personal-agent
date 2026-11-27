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

export type Sink = { kind: "browser" | "sandbox" | "dev"; origin: string };

export type VaultSetup = { id: string; kind: VaultKind; name: string; label: string; origin: string };

export const handle = (name: string) => `{{vault:${name}}}`;
