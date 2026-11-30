import type { ChannelId } from "./common";

export const handleOf = (name: string) => `{{vault:${name}}}`;

export type VaultKind = "login" | "card" | "note";

export type VaultItem = {
	id: string;
	name: string;
	kind: VaultKind;
	label: string;
	hint: string;
	origins: string[];
};

export type VaultSetup = { id: string; kind: VaultKind; name: string; label: string; origin: string };

export type VaultPayload =
	| { kind: "login"; username: string; password: string }
	| {
			kind: "card";
			number: string;
			holder: string;
			expMonth: number;
			expYear: number;
			code: string;
			postalCode: string;
	  }
	| { kind: "note"; value: string };

export type VaultEntryKind = "app.vault_saved" | "app.vault_dismissed";

export type VaultEntryData = { setupId: string; name: string; channel: ChannelId };
