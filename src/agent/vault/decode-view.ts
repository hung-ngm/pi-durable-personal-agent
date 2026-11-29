export type DecodedView = { text: string; starts: Int32Array };

type DecodedChar = { text: string; offset: number };

const decoder = new TextDecoder();

const ESCAPE =
	'(?:%[0-9a-f]{2})+|\\\\u[0-9a-f]{4}|\\\\["\\\\/bfnrt]|&(?:#[0-9]{1,7}|#x[0-9a-f]{1,6}|amp|lt|gt|quot|apos|nbsp);';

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
	"&nbsp;": " ",
};

function utf8Length(lead: number): number {
	if (lead < 0x80) return 1;
	if (lead >= 0xc2 && lead < 0xe0) return 2;
	if (lead >= 0xe0 && lead < 0xf0) return 3;
	if (lead >= 0xf0 && lead < 0xf5) return 4;
	return 0;
}

function percentChars(token: string): DecodedChar[] {
	const bytes = token.match(/%../g)?.map((pair) => Number.parseInt(pair.slice(1), 16)) ?? [];
	const chars: DecodedChar[] = [];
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

function tokenChars(token: string): DecodedChar[] {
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

export function decodedView(text: string, plus: boolean): DecodedView | null {
	const tokens = [...text.matchAll(new RegExp(plus ? `${ESCAPE}|\\+` : ESCAPE, "gi"))].flatMap((found) => {
		const chars = tokenChars(found[0]);
		return chars.length === 0 ? [] : [{ index: found.index, end: found.index + found[0].length, chars }];
	});
	if (tokens.length === 0) return null;
	const starts = new Int32Array(text.length + 1);
	const parts: string[] = [];
	let length = 0;
	let at = 0;
	const keep = (until: number) => {
		for (let index = at; index < until; index++) starts[length++] = index;
		parts.push(text.slice(at, until));
	};
	for (const { index, end, chars } of tokens) {
		keep(index);
		for (const char of chars) {
			for (let unit = 0; unit < char.text.length; unit++) starts[length++] = index + char.offset;
			parts.push(char.text);
		}
		at = end;
	}
	keep(text.length);
	starts[length] = text.length;
	return { text: parts.join(""), starts };
}
