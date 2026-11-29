import { base64 } from "../../base64";
import { MIN_SECRET_LENGTH } from "./parse";
import { type CardSecret, handle, type Secrets } from "./types";

export type MaskStream = { push(text: string): string; peek(): string; end(): string };

export type Mask = ((text: string) => string) & { stream(): MaskStream };

export type MaskEntry = { name: string } & Secrets;

type Form = { pattern: string; length: number; behind: number; name: string };

type Span = { start: number; end: number; handle: string };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const CONTEXT_WINDOW = 40;

const MAX_ENCODED_CHAR = 12;

const ESCAPE =
	/(?:%[0-9a-f]{2})+|\\u[0-9a-f]{4}|\\["\\/bfnrt]|&(?:#[0-9]{1,7}|#x[0-9a-f]{1,6}|amp|lt|gt|quot|apos|nbsp);/gi;

const ESCAPE_OR_PLUS = new RegExp(`${ESCAPE.source}|\\+`, "gi");

const JSON_ESCAPES: Readonly<Record<string, string>> = {
	'\\"': '"',
	"\\\\": "\\",
	"\\/": "/",
	"\\b": "\b",
	"\\f": "\f",
	"\\n": "\n",
	"\\r": "\r",
	"\\t": "\t",
};

const ENTITIES: Readonly<Record<string, string>> = {
	"&amp;": "&",
	"&lt;": "<",
	"&gt;": ">",
	"&quot;": '"',
	"&apos;": "'",
	"&nbsp;": "\u00a0",
};

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");

const caseless = (text: string) =>
	text.replace(/[a-z]/gi, (letter) => `[${letter.toLowerCase()}${letter.toUpperCase()}]`);

const hexOf = (value: number, width: number) => value.toString(16).padStart(width, "0");

function utf8Length(lead: number): number {
	if (lead < 0x80) return 1;
	if (lead >= 0xc2 && lead < 0xe0) return 2;
	if (lead >= 0xe0 && lead < 0xf0) return 3;
	if (lead >= 0xf0 && lead < 0xf5) return 4;
	return 0;
}

function percentChars(token: string): { text: string; offset: number }[] {
	const bytes = token.match(/%../g)?.map((pair) => Number.parseInt(pair.slice(1), 16)) ?? [];
	const chars: { text: string; offset: number }[] = [];
	for (let index = 0; index < bytes.length; ) {
		const length = utf8Length(bytes[index] ?? 0);
		const run = bytes.slice(index, index + length);
		const valid =
			length > 0 && run.length === length && run.slice(1).every((byte) => byte >= 0x80 && byte < 0xc0);
		const text = valid ? decoder.decode(Uint8Array.from(run)) : String.fromCharCode(bytes[index] ?? 0);
		chars.push({ text, offset: index * 3 });
		index += valid ? length : 1;
	}
	return chars;
}

function tokenChars(token: string): { text: string; offset: number }[] {
	if (token === "+") return [{ text: " ", offset: 0 }];
	if (token.startsWith("%")) return percentChars(token);
	if (token[1] === "u" || token[1] === "U")
		return [{ text: String.fromCharCode(Number.parseInt(token.slice(2), 16)), offset: 0 }];
	const lower = token.toLowerCase();
	const known = JSON_ESCAPES[token] ?? ENTITIES[lower];
	if (known !== undefined) return [{ text: known, offset: 0 }];
	const codePoint = lower.startsWith("&#x")
		? Number.parseInt(lower.slice(3, -1), 16)
		: Number.parseInt(lower.slice(2, -1), 10);
	return codePoint <= 0x10ffff ? [{ text: String.fromCodePoint(codePoint), offset: 0 }] : [];
}

function decodedView(text: string, escapes: RegExp): { text: string; starts: Int32Array } | null {
	escapes.lastIndex = 0;
	const escaped = escapes.test(text);
	escapes.lastIndex = 0;
	if (!escaped) return null;
	const starts = new Int32Array(text.length + 1);
	const parts: string[] = [];
	let length = 0;
	let at = 0;
	const keep = (until: number) => {
		for (let index = at; index < until; index++) starts[length++] = index;
		parts.push(text.slice(at, until));
	};
	for (const found of text.matchAll(escapes)) {
		const chars = tokenChars(found[0]);
		if (chars.length === 0) continue;
		keep(found.index);
		for (const char of chars) {
			for (let unit = 0; unit < char.text.length; unit++) starts[length++] = found.index + char.offset;
			parts.push(char.text);
		}
		at = found.index + found[0].length;
	}
	keep(text.length);
	starts[length] = text.length;
	return { text: parts.join(""), starts };
}

function base64Windows(value: string): string[] {
	const bytes = encoder.encode(value);
	return [0, 1, 2].flatMap((offset) => {
		const shifted = new Uint8Array(offset + bytes.length);
		shifted.set(bytes, offset);
		const encoded = base64(shifted);
		const inner = encoded.slice(Math.ceil((offset * 8) / 6), Math.floor((shifted.length * 8) / 6));
		return [inner, inner.replaceAll("+", "-").replaceAll("/", "_")];
	});
}

function valueForms(name: string, value: string): Form[] {
	if (value.length < MIN_SECRET_LENGTH) return [];
	const hex = [...encoder.encode(value)].map((byte) => hexOf(byte, 2)).join("");
	const windows = base64Windows(value).filter((form) => form.length >= MIN_SECRET_LENGTH);
	return [
		{ pattern: escapeRegex(value), length: value.length },
		{ pattern: caseless(hex), length: hex.length },
		...[...new Set(windows)].map((form) => ({ pattern: escapeRegex(form), length: form.length })),
	].map((form) => ({ ...form, behind: 0, name }));
}

const CARD_GAP = "[ \\u00a0+-]?";

const LABELS = [
	"cvv",
	"cvv2",
	"cvc",
	"cvc2",
	"cvn",
	"csc",
	"cid",
	"security code",
	"card code",
	"verification code",
	"exp",
	"expiry",
	"expires",
	"expiration",
	"valid thru",
	"good thru",
];
const LABEL_PATTERN = LABELS.map((label) => caseless(label).replaceAll(" ", "[\\s_-]?")).join("|");
const LABEL_LENGTH = Math.max(...LABELS.map((label) => label.length));

function cardForms(name: string, card: CardSecret): Form[] {
	const digits = [...card.number];
	const grouped = digits.map(escapeRegex).join(CARD_GAP);
	const groupedLength = digits.length * 2 - 1;
	const month = card.expMonth < 10 ? `0?${card.expMonth}` : String(card.expMonth);
	const short = String(card.expYear % 100).padStart(2, "0");
	const gap = "\\s{0,2}[/-]\\s{0,2}";
	const expiry = `${month}${gap}(?:${card.expYear}|${short})|${card.expYear}${gap}${month}`;
	const near = (target: string, length: number): Form => {
		const bounded = `(?<!\\d)(?:${target})(?!\\d)`;
		return {
			pattern: `${bounded}(?<=(?:${LABEL_PATTERN}|${grouped})[\\s\\S]{0,${CONTEXT_WINDOW}}?${bounded})`,
			length: length + 1,
			behind: Math.max(LABEL_LENGTH, groupedLength) + CONTEXT_WINDOW + length + 1,
			name,
		};
	};
	return [
		{ pattern: grouped, length: groupedLength, behind: 0, name },
		...(/^\d{3,4}$/.test(card.code) ? [near(card.code, card.code.length)] : []),
		near(expiry, 11),
	];
}

function maskOf(apply: (text: string) => string, stream: () => MaskStream): Mask {
	return Object.assign(apply, { stream });
}

const passThrough: MaskStream = { push: (text) => text, peek: () => "", end: () => "" };

export const identity: Mask = maskOf(
	(text) => text,
	() => passThrough,
);

export function compileMask(entries: readonly MaskEntry[]): Mask {
	const forms = entries.flatMap(({ name, values, card }) => [
		...values.flatMap((value) => valueForms(name, value)),
		...(card === undefined ? [] : cardForms(name, card)),
	]);
	if (forms.length === 0) return identity;
	forms.sort((left, right) => right.length - left.length);
	const pattern = new RegExp(forms.map((form) => `(?:${form.pattern})`).join("|"), "g");
	const anchored = forms.map((form) => ({
		pattern: new RegExp(form.pattern, "y"),
		handle: handle(form.name),
	}));
	const span = MAX_ENCODED_CHAR * Math.max(...forms.map((form) => form.length)) + 1;
	const spaced = entries.some(({ values }) => values.some((value) => value.includes(" ")));
	const behind = MAX_ENCODED_CHAR * Math.max(1, ...forms.map((form) => form.behind));

	const handleAt = (text: string, found: RegExpExecArray) =>
		anchored.find(({ pattern }) => {
			pattern.lastIndex = found.index;
			return pattern.exec(text)?.[0] === found[0];
		})?.handle ?? "";

	const spansIn = (text: string, starts: Int32Array | null, spans: Span[]) => {
		const at = (index: number) => (starts === null ? index : (starts[index] ?? index));
		pattern.lastIndex = 0;
		for (let found = pattern.exec(text); found !== null; found = pattern.exec(text))
			spans.push({
				start: at(found.index),
				end: at(found.index + found[0].length),
				handle: handleAt(text, found),
			});
	};

	const replaceFrom = (text: string, start: number, stop: number): { out: string; next: number } => {
		const spans: Span[] = [];
		spansIn(text, null, spans);
		for (const escapes of spaced ? [ESCAPE, ESCAPE_OR_PLUS] : [ESCAPE]) {
			const view = decodedView(text, escapes);
			if (view !== null) spansIn(view.text, view.starts, spans);
		}
		spans.sort((left, right) => left.start - right.start || right.end - left.end);
		let out = "";
		let at = start;
		for (const found of spans) {
			if (found.start < at || found.start >= stop) continue;
			out += text.slice(at, found.start) + found.handle;
			at = found.end;
		}
		const next = Math.max(at, stop);
		return { out: out + text.slice(at, next), next };
	};

	const stream = (): MaskStream => {
		let context = "";
		let pending = "";
		return {
			push(text) {
				const buffer = context + pending + text;
				const stop = buffer.length - span;
				if (stop <= context.length) {
					pending += text;
					return "";
				}
				const { out, next } = replaceFrom(buffer, context.length, stop);
				context = buffer.slice(Math.max(0, next - behind), next);
				pending = buffer.slice(next);
				return out;
			},
			peek() {
				const buffer = context + pending;
				return replaceFrom(buffer, context.length, buffer.length).out;
			},
			end() {
				const buffer = context + pending;
				const { out } = replaceFrom(buffer, context.length, buffer.length);
				context = "";
				pending = "";
				return out;
			},
		};
	};

	return maskOf((text) => replaceFrom(text, 0, text.length).out, stream);
}
