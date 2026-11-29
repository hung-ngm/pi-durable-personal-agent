import { base64 } from "../../base64";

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

const encodeBase64 = (value: string) => base64(encoder.encode(value));

const encodeBase64Url = (value: string) =>
	encodeBase64(value).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");

export function decodeBase64Url(data: string): string {
	try {
		const binary = atob(data.replaceAll("-", "+").replaceAll("_", "/"));
		return decoder.decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
	} catch {
		return "";
	}
}

const oneLine = (value: string) => value.replace(/[\r\n]+/gu, " ").trim();

const encodedWord = (value: string) =>
	/^[\x20-\x7e]*$/u.test(value) ? value : `=?UTF-8?B?${encodeBase64(value)}?=`;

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
	return encodeBase64Url(`${headers.join("\r\n")}\r\n\r\n${message.body}`);
}
