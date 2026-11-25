import { MIN_SECRET_LENGTH } from "./parse";
import { handle } from "./types";

export type Mask = (text: string) => string;

const encoder = new TextEncoder();

function base64(value: string): string {
	return btoa(String.fromCharCode(...encoder.encode(value))).replace(/=+$/, "");
}

function forms(value: string): string[] {
	const hex = [...encoder.encode(value)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
	const standard = base64(value);
	return [
		value,
		JSON.stringify(value).slice(1, -1),
		encodeURIComponent(value),
		hex,
		hex.toUpperCase(),
		standard,
		standard.replaceAll("+", "-").replaceAll("/", "_"),
	];
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const identity: Mask = (text) => text;

export function compileMask(entries: readonly { name: string; values: readonly string[] }[]): Mask {
	const replacements = new Map<string, string>();
	for (const { name, values } of entries)
		for (const value of values)
			for (const form of forms(value))
				if (form.length >= MIN_SECRET_LENGTH && !replacements.has(form)) replacements.set(form, handle(name));
	if (replacements.size === 0) return identity;
	const pattern = new RegExp(
		[...replacements.keys()]
			.sort((left, right) => right.length - left.length)
			.map(escapeRegex)
			.join("|"),
		"g",
	);
	return (text) => text.replace(pattern, (found) => replacements.get(found) ?? found);
}
