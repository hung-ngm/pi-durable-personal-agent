export type VaultKind = "login" | "card" | "note";

export type VaultItem = {
	id: string;
	name: string;
	kind: VaultKind;
	label: string;
	hint: string;
	origins: string[];
};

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

export type AddVaultItem = {
	name: string;
	label: string;
	origins: string[];
	payload: VaultPayload;
	setupId?: string;
};

export type AddResult =
	| { ok: true; item: VaultItem; created: boolean }
	| { ok: false; status: 400 | 409 | 503; error: string };

export type SinkKind = "browser" | "sandbox" | "dev";

export type Sink = { kind: SinkKind; origin: string };

export type CardSecret = { number: string; code: string; expMonth: number; expYear: number };

export type Secrets = { values: readonly string[]; card?: CardSecret };

export type VaultSetup = { id: string; kind: VaultKind; name: string; label: string; origin: string };

export const handle = (name: string) => `{{vault:${name}}}`;
