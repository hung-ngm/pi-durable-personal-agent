import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { type Db, openDb } from "../src/agent/core/db";
import { importMasterKey, open, seal } from "../src/agent/domains/vault/crypto";
import { maskExtension } from "../src/agent/domains/vault/hooks";
import { compileMask } from "../src/agent/domains/vault/mask";
import { canonicalOrigin, parseAddVaultItem } from "../src/agent/domains/vault/parse";
import type { AddVaultItem } from "../src/agent/domains/vault/types";
import { Vault } from "../src/agent/domains/vault/vault";
import { TEST_BINDINGS } from "./bindings";

const PASSWORD = "correct-horse-battery";

const login = (name = "github", origins = ["https://github.com"]): AddVaultItem => ({
	name,
	label: "GitHub",
	origins,
	payload: { kind: "login", username: "octo", password: PASSWORD },
});

async function withVault<T>(use: (vault: Vault, db: Db) => Promise<T>): Promise<T> {
	return runInDurableObject(
		env.USER_AGENT.getByName(`vault-store-${crypto.randomUUID()}`),
		async (_i, state) => {
			const db = await openDb(state.storage);
			const vault = await Vault.open(db, TEST_BINDINGS.VAULT_MASTER_KEY);
			vault.allowDevSink();
			return use(vault, db);
		},
	);
}

describe("vault store", () => {
	it("lists an added item with its hint and origins, and never its value", async () => {
		const listed = await withVault(async (vault) => {
			await vault.add(login(), "id-1", 1);
			return vault.list();
		});
		expect(listed).toEqual([
			{
				id: "id-1",
				name: "github",
				kind: "login",
				label: "GitHub",
				hint: "octo",
				origins: ["https://github.com"],
			},
		]);
		expect(JSON.stringify(listed)).not.toContain(PASSWORD);
	});

	it("opens a secret only for an origin on its allowlist", async () => {
		const results = await withVault(async (vault) => {
			await vault.add(login(), "id-1", 1);
			await vault.add(login("empty", []), "id-2", 1);
			return Promise.all([
				vault.openSecret("github", { kind: "dev", origin: "https://github.com" }),
				vault.openSecret("github", { kind: "dev", origin: "https://evil.example" }),
				vault.openSecret("empty", { kind: "dev", origin: "https://github.com" }),
			]);
		});
		expect(results[0]).toEqual({
			ok: true,
			payload: { kind: "login", username: "octo", password: PASSWORD },
		});
		expect(results[1]).toMatchObject({ ok: false });
		expect(results[2]).toMatchObject({ ok: false });
	});

	it("fails to decrypt a row whose origins or name changed", async () => {
		const results = await withVault(async (vault, db) => {
			await vault.add(login(), "id-1", 1);
			await vault.add(login("other"), "id-2", 1);
			await db.run(
				`UPDATE vault_items SET origins = '["https://evil.example","https://github.com"]' WHERE name = 'github'`,
			);
			await db.run("UPDATE vault_items SET name = 'renamed' WHERE name = 'other'");
			return Promise.all([
				vault.openSecret("github", { kind: "dev", origin: "https://evil.example" }),
				vault.openSecret("renamed", { kind: "dev", origin: "https://github.com" }),
			]);
		});
		expect(results.map((result) => result.ok)).toEqual([false, false]);
	});

	it("opens a secret for an origin written in another case or with :443, never for a non-https origin", async () => {
		const results = await withVault(async (vault) => {
			await vault.add(login(), "id-1", 1);
			return Promise.all(
				["https://GitHub.com", "https://github.com:443/", "https://github.com.", "http://github.com"].map(
					(origin) => vault.openSecret("github", { kind: "browser", origin }),
				),
			);
		});
		expect(results.map((result) => result.ok)).toEqual([true, true, false, false]);
	});

	it("opens a secret for a dev sink only when dev tools are on", async () => {
		const result = await runInDurableObject(
			env.USER_AGENT.getByName(`vault-store-${crypto.randomUUID()}`),
			async (_i, state) => {
				const vault = await Vault.open(await openDb(state.storage), TEST_BINDINGS.VAULT_MASTER_KEY);
				await vault.add(login(), "id-1", 1);
				return vault.openSecret("github", { kind: "dev", origin: "https://github.com" });
			},
		);
		expect(result).toEqual({ ok: false, error: "A dev sink cannot open vault secrets." });
	});

	it("opens the vault and masks the other secrets when one row holds a value that is not JSON", async () => {
		const masked = await withVault(async (vault, db) => {
			await vault.add(login(), "id-1", 1);
			const key = await importMasterKey(TEST_BINDINGS.VAULT_MASTER_KEY);
			if (key === null) throw new Error("no key");
			const origins = '["https://bad.example"]';
			const ciphertext = await seal(key, { id: "id-2", name: "bad", kind: "note", origins }, "{not json");
			await db.run(
				`INSERT INTO vault_items (id, name, kind, label, hint, origins, ciphertext, created_at)
				VALUES ('id-2', 'bad', 'note', 'Bad', '', ?, ?, 1)`,
				origins,
				ciphertext,
			);
			const reopened = await Vault.open(db, TEST_BINDINGS.VAULT_MASTER_KEY);
			return reopened.mask(`pw ${PASSWORD}`);
		});
		expect(masked).toBe("pw {{vault:github}}");
	});

	it("keeps masking a deleted secret's values", async () => {
		const masked = await withVault(async (vault) => {
			await vault.add(login(), "id-1", 1);
			await vault.remove("github");
			return vault.mask(`pw ${PASSWORD}`);
		});
		expect(masked).toBe("pw {{vault:github}}");
	});

	it("refuses a taken name as a conflict", async () => {
		const second = await withVault(async (vault) => {
			await vault.add(login(), "id-1", 1);
			return vault.add(login(), "id-2", 2);
		});
		expect(second).toMatchObject({ ok: false, code: "conflict" });
	});

	it("is locked without a valid master key", async () => {
		const added = await runInDurableObject(env.USER_AGENT.getByName("vault-locked"), async (_i, state) =>
			(await Vault.open(await openDb(state.storage), "short")).add(login(), "id-1", 1),
		);
		expect(added).toMatchObject({ ok: false, code: "locked" });
	});
});

describe("parseAddVaultItem", () => {
	it("rejects a short secret and an inexact origin without repeating the value", () => {
		const short = parseAddVaultItem({ ...login(), payload: { kind: "note", value: "abc1234" } });
		expect(short).toEqual({ ok: false, error: "payload.value must be at least 8 characters." });
		for (const origin of ["http://github.com", "https://github.com/login", "https://*.github.com"])
			expect(parseAddVaultItem(login("github", [origin])).ok).toBe(false);
		const card = parseAddVaultItem({
			...login(),
			payload: {
				kind: "card",
				number: "4242 4242",
				holder: "O",
				expMonth: 1,
				expYear: 2030,
				code: "123",
				postalCode: "",
			},
		});
		expect(JSON.stringify(card)).not.toContain("4242");
	});

	it("lowercases the host and drops :443, and rejects trailing dots, bad labels and IP literals", () => {
		expect(canonicalOrigin("https://GitHub.com")).toBe("https://github.com");
		expect(canonicalOrigin("https://github.com:443")).toBe("https://github.com");
		expect(canonicalOrigin("https://github.com:8443/")).toBe("https://github.com:8443");
		for (const origin of [
			"https://github.com.",
			"https://.",
			"https://-",
			"https://-github.com",
			"https://127.0.0.1",
			"https://2130706433",
			"https://[::1]",
			"https://github.com/?",
			"https://github.com/#",
			"https://@github.com",
		])
			expect(canonicalOrigin(origin)).toBeNull();
	});

	it("canonicalizes and sorts origins", () => {
		const parsed = parseAddVaultItem(login("github", ["https://www.github.com/", "https://github.com"]));
		expect(parsed.ok && parsed.value.origins).toEqual(["https://github.com", "https://www.github.com"]);
	});
});

describe("mask", () => {
	it("replaces the value and its JSON, URL, hex and base64 forms with the handle", () => {
		const value = "p@ss word/+?";
		const mask = compileMask([{ name: "github", values: [value] }]);
		const hex = [...new TextEncoder().encode(value)]
			.map((byte) => byte.toString(16).padStart(2, "0"))
			.join("");
		for (const form of [
			value,
			JSON.stringify(value).slice(1, -1),
			encodeURIComponent(value),
			hex,
			hex.toUpperCase(),
			hex.replace(/[a-f]/, (letter) => letter.toUpperCase()),
			btoa(value),
			btoa(value).replaceAll("+", "-").replaceAll("/", "_"),
		])
			expect(mask(`before ${form} after`)).toBe("before {{vault:github}} after");
		expect(mask("nothing here")).toBe("nothing here");
	});

	it("masks padded base64 and a base64 value at the start of a longer encoding", () => {
		const padded = compileMask([{ name: "github", values: ["twenty-byte-password"] }]);
		expect(padded(`token ${btoa("twenty-byte-password")} end`)).toBe("token {{vault:github}} end");
		const mask = compileMask([{ name: "github", values: [PASSWORD] }]);
		expect(mask(`blob ${btoa(`${PASSWORD}tail`)}`)).toMatch(/^blob \{\{vault:github\}\}[A-Za-z0-9+/=]+$/);
	});

	it("masks a card number grouped with spaces, dashes or plus signs", () => {
		const mask = compileMask([
			{ name: "visa", values: ["4111111111111111"], card: { number: "4111111111111111" } },
		]);
		for (const form of [
			"4111111111111111",
			"4111 1111 1111 1111",
			"4111-1111-1111-1111",
			"4111+1111+1111+1111",
		])
			expect(mask(`card ${form} ok`)).toBe("card {{vault:visa}} ok");
		expect(mask("order 4111 ships")).toBe("order 4111 ships");
	});

	it("masks a value used as an object key in structured output", () => {
		const mask = compileMask([{ name: "github", values: [PASSWORD] }]);
		const handlers = maskExtension(mask).hooks?.[0]?.handlers as {
			afterTool: (call: unknown, result: unknown) => unknown;
		};
		const masked = handlers.afterTool({}, { structuredOutput: { [PASSWORD]: "x" } });
		expect(masked).toEqual({ structuredOutput: { "{{vault:github}}": "x" } });
	});

	it("masks 1 MB of tool output with 50 secrets in under 50 ms", () => {
		const secrets = Array.from({ length: 50 }, (_, index) => ({
			name: `s${index}`,
			values: [`secret-value-${index}-${"x".repeat(index)}`],
		}));
		const mask = compileMask(secrets);
		const text = `${"lorem ipsum dolor sit amet ".repeat(40_000)}secret-value-7-xxxxxxx`;
		const started = performance.now();
		const masked = mask(text);
		const elapsed = performance.now() - started;
		expect(masked.endsWith("{{vault:s7}}")).toBe(true);
		expect(elapsed).toBeLessThan(50);
	});
});

describe("vault crypto", () => {
	const bound = { id: "id-1", name: "github", kind: "note" as const, origins: "[]" };
	const url = (bytes: Uint8Array) =>
		btoa(String.fromCharCode(...bytes))
			.replaceAll("+", "-")
			.replaceAll("/", "_")
			.replace(/=+$/, "");

	it("refuses a ciphertext with extra segments or an IV that is not 12 bytes", async () => {
		const key = await importMasterKey(TEST_BINDINGS.VAULT_MASTER_KEY);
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
