import type { VaultKind } from "../../../shared/contracts";
import { base64 } from "../../base64";

export type Bound = { id: string; name: string; kind: VaultKind; origins: string };

const VERSION = "v1";

const encoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
	return base64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
	const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
	return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function associatedData(bound: Bound): Uint8Array<ArrayBuffer> {
	return Uint8Array.from(
		encoder.encode(["vault", bound.id, bound.name, bound.kind, bound.origins].join("\0")),
	);
}

export async function importMasterKey(base64: string): Promise<CryptoKey | null> {
	let raw: Uint8Array<ArrayBuffer>;
	try {
		raw = Uint8Array.from(atob(base64.trim()), (char) => char.charCodeAt(0));
	} catch {
		return null;
	}
	if (raw.byteLength !== 32) return null;
	return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function seal(key: CryptoKey, bound: Bound, plaintext: string): Promise<string> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const sealed = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv, additionalData: associatedData(bound) },
		key,
		encoder.encode(plaintext),
	);
	return [VERSION, toBase64Url(iv), toBase64Url(new Uint8Array(sealed))].join(".");
}

export async function open(key: CryptoKey, bound: Bound, ciphertext: string): Promise<string | null> {
	const parts = ciphertext.split(".");
	const [version, iv = "", sealed = ""] = parts;
	if (parts.length !== 3 || version !== VERSION) return null;
	try {
		const nonce = fromBase64Url(iv);
		if (nonce.byteLength !== 12) return null;
		const plain = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: nonce, additionalData: associatedData(bound) },
			key,
			fromBase64Url(sealed),
		);
		return new TextDecoder().decode(plain);
	} catch {
		return null;
	}
}
