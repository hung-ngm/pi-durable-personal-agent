import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { type Db, openDb } from "../../src/agent/core/db";
import { importMasterKey, seal } from "../../src/agent/domains/vault/crypto";
import type { AddVaultItem } from "../../src/agent/domains/vault/types";
import { Vault } from "../../src/agent/domains/vault/vault";
import { TEST_BINDINGS } from "../bindings";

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
