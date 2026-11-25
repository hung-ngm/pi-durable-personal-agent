import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { type Db, openDb } from "../src/agent/db";
import { compileMask } from "../src/agent/vault/mask";
import { parseAddVaultItem } from "../src/agent/vault/parse";
import type { AddVaultItem } from "../src/agent/vault/types";
import { Vault } from "../src/agent/vault/vault";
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
			return use(await Vault.open(db, TEST_BINDINGS.VAULT_MASTER_KEY), db);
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

	it("refuses a taken name with 409", async () => {
		const second = await withVault(async (vault) => {
			await vault.add(login(), "id-1", 1);
			return vault.add(login(), "id-2", 2);
		});
		expect(second).toMatchObject({ ok: false, status: 409 });
	});

	it("is locked without a valid master key", async () => {
		const added = await runInDurableObject(env.USER_AGENT.getByName("vault-locked"), async (_i, state) =>
			(await Vault.open(await openDb(state.storage), "short")).add(login(), "id-1", 1),
		);
		expect(added).toMatchObject({ ok: false, status: 503 });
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

	it("canonicalizes and sorts origins", () => {
		const parsed = parseAddVaultItem(login("github", ["https://www.github.com/", "https://github.com"]));
		expect(parsed.ok && parsed.value.origins).toEqual(["https://github.com", "https://www.github.com"]);
	});
});

describe("mask", () => {
	it("replaces the value and its encodings with the handle", () => {
		const mask = compileMask([{ name: "github", values: ["p@ss word/+?"] }]);
		const bytes = new TextEncoder().encode("p@ss word/+?");
		const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
		const base64 = btoa("p@ss word/+?");
		for (const form of [
			"p@ss word/+?",
			JSON.stringify("p@ss word/+?").slice(1, -1),
			encodeURIComponent("p@ss word/+?"),
			hex,
			hex.toUpperCase(),
			base64,
			base64.replaceAll("+", "-").replaceAll("/", "_"),
		])
			expect(mask(`before ${form} after`)).toBe("before {{vault:github}} after");
		expect(mask("nothing here")).toBe("nothing here");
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
