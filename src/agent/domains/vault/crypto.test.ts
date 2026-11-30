import { describe, expect, it } from "vitest";
import { importMasterKey, open, seal } from "./crypto";

const MASTER_KEY = btoa("k".repeat(32));

describe("vault crypto", () => {
	const bound = { id: "id-1", name: "github", kind: "note" as const, origins: "[]" };
	const url = (bytes: Uint8Array) =>
		btoa(String.fromCharCode(...bytes))
			.replaceAll("+", "-")
			.replaceAll("/", "_")
			.replace(/=+$/, "");

	it("refuses a ciphertext with extra segments or an IV that is not 12 bytes", async () => {
		const key = await importMasterKey(MASTER_KEY);
		if (key === null) throw new Error("no key");
		const sealed = await seal(key, bound, "secret-value");
		expect(await open(key, bound, sealed)).toBe("secret-value");
		expect(await open(key, bound, `${sealed}.trailing.garbage`)).toBeNull();

		const iv = new Uint8Array(16);
		const encrypted = await crypto.subtle.encrypt(
			{ name: "AES-GCM", iv, additionalData: new TextEncoder().encode("vault\0id-1\0github\0note\0[]") },
			key,
			new TextEncoder().encode("secret-value"),
		);
		expect(await open(key, bound, `v1.${url(iv)}.${url(new Uint8Array(encrypted))}`)).toBeNull();
	});
});

describe("large inputs", () => {
	it("seals and opens a secret larger than the stack holds", async () => {
		const key = await importMasterKey(MASTER_KEY);
		if (key === null) throw new Error("bad test key");
		const bound = { id: "1", name: "big", kind: "note" as const, origins: "" };
		const plaintext = "s".repeat(300_000);

		expect(await open(key, bound, await seal(key, bound, plaintext))).toBe(plaintext);
	});
});
