import { compile, type Schema } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export function parser<T, U>(schema: Schema<T>, refine: (value: T) => Parsed<U>) {
	const validator = compile(schema, { formats });
	return (input: unknown): Parsed<U> => {
		const result = validator.validate(input);
		if (!result.ok) {
			const [first] = result.errors;
			return { ok: false, error: `${first?.path || "input"}: ${first?.message ?? "invalid"}` };
		}
		return refine(result.value);
	};
}

export function trimmed(value: string, name: string, max: number, min = 1): Parsed<string> {
	const text = value.trim();
	if (text.length < min) return { ok: false, error: `${name} must not be empty.` };
	if (text.length > max) return { ok: false, error: `${name} must be at most ${max} characters.` };
	return { ok: true, value: text };
}

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function dnsName(host: string): boolean {
	const labels = host.split(".");
	return (
		host.length <= 253 &&
		labels.length >= 2 &&
		labels.every((label) => DNS_LABEL.test(label)) &&
		!/^\d+$/.test(labels.at(-1) ?? "")
	);
}

export const errorText = (error: unknown) =>
	(error instanceof Error ? error.message : String(error)).slice(0, 300);
