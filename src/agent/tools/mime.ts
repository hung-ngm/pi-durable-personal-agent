import { fromBase64Url, toBase64, toBase64Url } from "../../lib/encoding";

export type Outgoing = {
	to: readonly string[];
	cc?: readonly string[];
	bcc?: readonly string[];
	subject: string;
	body: string;
	inReplyTo?: string;
};

const decoder = new TextDecoder();
const encoder = new TextEncoder();

export function decodeBase64Url(data: string): string {
	try {
		return decoder.decode(fromBase64Url(data));
	} catch {
		return "";
	}
}

const oneLine = (value: string) => value.replace(/[\r\n]+/gu, " ").trim();

const encodedWord = (value: string) =>
	/^[\x20-\x7e]*$/u.test(value) ? value : `=?UTF-8?B?${toBase64(encoder.encode(value))}?=`;

export function rfc822(message: Outgoing, messageId: string): string {
	const addresses = (name: string, values: readonly string[] | undefined) =>
		values === undefined || values.length === 0 ? [] : [`${name}: ${values.map(oneLine).join(", ")}`];
	const reply = message.inReplyTo === undefined ? undefined : oneLine(message.inReplyTo);
	const headers = [
		...addresses("To", message.to),
		...addresses("Cc", message.cc),
		...addresses("Bcc", message.bcc),
		`Subject: ${encodedWord(oneLine(message.subject))}`,
		`Message-ID: ${messageId}`,
		...(reply === undefined ? [] : [`In-Reply-To: ${reply}`, `References: ${reply}`]),
		"MIME-Version: 1.0",
		'Content-Type: text/plain; charset="UTF-8"',
		"Content-Transfer-Encoding: 8bit",
	];
	return toBase64Url(encoder.encode(`${headers.join("\r\n")}\r\n\r\n${message.body}`));
}
