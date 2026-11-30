import { handleOf } from "../../../../shared/contracts";
import { toBase64, toBase64Url, toHex } from "../../../lib/encoding";
import { MIN_SECRET_LENGTH } from "./parse";
import type { Secrets } from "./types";

export type Mask = (text: string) => string;

export type MaskEntry = { name: string } & Secrets;

type Form = { pattern: string; length: number; name: string };

const encoder = new TextEncoder();

const CARD_GAP = "[ \\u00a0+-]?";

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");

const caseless = (text: string) =>
	text.replace(/[a-z]/gi, (letter) => `[${letter.toLowerCase()}${letter.toUpperCase()}]`);

function valueForms(name: string, value: string): Form[] {
	if (value.length < MIN_SECRET_LENGTH) return [];
	const bytes = encoder.encode(value);
	const hex = toHex(bytes);
	const literals = new Set([value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)]);
	const base64s = new Set([toBase64(bytes).replace(/=+$/, ""), toBase64Url(bytes)]);
	return [
		...[...literals].map((form) => ({ pattern: escapeRegex(form), length: form.length, name })),
		...[...base64s].map((form) => ({ pattern: `${escapeRegex(form)}={0,2}`, length: form.length, name })),
		{ pattern: caseless(hex), length: hex.length, name },
	];
}

const cardForm = (name: string, number: string): Form => ({
	pattern: [...number].join(CARD_GAP),
	length: number.length * 2 - 1,
	name,
});

export const identity: Mask = (text) => text;

export function compileMask(entries: readonly MaskEntry[]): Mask {
	const forms = entries.flatMap(({ name, values, card }) => [
		...values.flatMap((value) => valueForms(name, value)),
		...(card === undefined ? [] : [cardForm(name, card.number)]),
	]);
	if (forms.length === 0) return identity;
	forms.sort((left, right) => right.length - left.length);
	const pattern = new RegExp(forms.map((form) => `(${form.pattern})`).join("|"), "g");
	const handles = forms.map((form) => handleOf(form.name));
	return (text) =>
		text.replace(pattern, (...found: unknown[]) => {
			const handle = handles[found.findIndex((group, index) => index > 0 && group !== undefined) - 1];
			if (handle === undefined) throw new Error("A mask match has no capturing form.");
			return handle;
		});
}
