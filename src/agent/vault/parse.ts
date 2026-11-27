import { arr, compile, int, lit, obj, opt, type Static, str, union } from "@earendil-works/pi-schema";
import type { Parsed } from "../memory/parse";

export const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const MIN_SECRET_LENGTH = 8;
const MAX_ORIGINS = 20;

export const VaultPayloadSchema = union([
	obj({ kind: lit("login"), username: str({ maxLength: 200 }), password: str({ maxLength: 1000 }) }),
	obj({
		kind: lit("card"),
		number: str({ maxLength: 40 }),
		holder: str({ maxLength: 100 }),
		expMonth: int({ minimum: 1, maximum: 12 }),
		expYear: int({ minimum: 2000, maximum: 2099 }),
		code: str({ maxLength: 4 }),
		postalCode: str({ maxLength: 16 }),
	}),
	obj({ kind: lit("note"), value: str({ maxLength: 10_000 }) }),
]);

export const AddVaultItemSchema = obj({
	name: str({ maxLength: 40 }),
	label: str({ maxLength: 80 }),
	origins: arr(str({ maxLength: 300 }), { maxItems: MAX_ORIGINS }),
	payload: VaultPayloadSchema,
	setupId: opt(str({ maxLength: 64 })),
});

export type VaultPayload = Static<typeof VaultPayloadSchema>;
export type AddVaultItem = Static<typeof AddVaultItemSchema>;

const validateAdd = compile(AddVaultItemSchema);
const validatePayload = compile(VaultPayloadSchema);

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

export function canonicalOrigin(text: string): string | null {
	let url: URL;
	try {
		url = new URL(text.trim());
	} catch {
		return null;
	}
	const bare = url.username === "" && url.password === "" && url.search === "" && url.hash === "";
	const host = /^[a-z0-9.-]+$|^\[[0-9a-f:.]+\]$/.test(url.hostname);
	if (url.protocol !== "https:" || !bare || !host || url.pathname !== "/") return null;
	return text.trim() === url.origin || text.trim() === `${url.origin}/` ? url.origin : null;
}

export function canonicalOrigins(list: readonly string[]): string[] | null {
	const origins = list.map(canonicalOrigin);
	if (origins.some((origin) => origin === null)) return null;
	return [...new Set(origins.filter((origin) => origin !== null))].sort();
}

function cardNumber(text: string): string {
	return text.replace(/[\s-]/g, "");
}

function checkedPayload(payload: VaultPayload): Parsed<VaultPayload> {
	switch (payload.kind) {
		case "login":
			if (payload.username.trim() === "") return fail("payload.username must not be empty.");
			if (payload.password.length < MIN_SECRET_LENGTH)
				return fail(`payload.password must be at least ${MIN_SECRET_LENGTH} characters.`);
			return { ok: true, value: { ...payload, username: payload.username.trim() } };
		case "note":
			if (payload.value.length < MIN_SECRET_LENGTH)
				return fail(`payload.value must be at least ${MIN_SECRET_LENGTH} characters.`);
			return { ok: true, value: payload };
		case "card": {
			const number = cardNumber(payload.number);
			if (!/^\d{12,19}$/.test(number)) return fail("payload.number must be 12 to 19 digits.");
			if (!/^\d{3,4}$/.test(payload.code)) return fail("payload.code must be 3 or 4 digits.");
			if (payload.holder.trim() === "") return fail("payload.holder must not be empty.");
			return { ok: true, value: { ...payload, number, holder: payload.holder.trim() } };
		}
	}
}

export function parseAddVaultItem(input: unknown): Parsed<AddVaultItem> {
	const result = validateAdd.validate(input);
	if (!result.ok) return fail(`${result.errors[0]?.path || "input"} is invalid.`);
	const { name, label, origins, payload, setupId } = result.value;
	if (!NAME_PATTERN.test(name)) return fail("name must be 1 to 40 lowercase letters, digits or dashes.");
	if (label.trim() === "") return fail("label must not be empty.");
	const canonical = canonicalOrigins(origins);
	if (canonical === null) return fail("origins must be exact https origins, such as https://github.com.");
	const checked = checkedPayload(payload);
	if (!checked.ok) return checked;
	return {
		ok: true,
		value: {
			name,
			label: label.trim(),
			origins: canonical,
			payload: checked.value,
			...(setupId === undefined ? {} : { setupId }),
		},
	};
}

export function parsePayload(input: unknown): VaultPayload | null {
	const result = validatePayload.validate(input);
	return result.ok ? result.value : null;
}

export function secretValues(payload: VaultPayload): string[] {
	const values =
		payload.kind === "login"
			? [payload.password]
			: payload.kind === "note"
				? [payload.value]
				: [payload.number];
	return values.filter((value) => value.length >= MIN_SECRET_LENGTH);
}

const BRANDS: [RegExp, string][] = [
	[/^4/, "Visa"],
	[/^(5[1-5]|2[2-7])/, "Mastercard"],
	[/^3[47]/, "Amex"],
	[/^6/, "Discover"],
];

export function hintOf(payload: VaultPayload): string {
	if (payload.kind === "login") return payload.username;
	if (payload.kind === "note") return "";
	const brand = BRANDS.find(([pattern]) => pattern.test(payload.number))?.[1] ?? "Card";
	return `${brand} ending ${payload.number.slice(-4)}`;
}
