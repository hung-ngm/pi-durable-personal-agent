import type { Db } from "../db";
import { importMasterKey } from "./crypto";
import { compileMask, identity, type Mask } from "./mask";
import { type Added, addItem, deleteItem, listItems, maskEntries, type Opened, openSecret } from "./store";
import type { AddVaultItem, Sink, VaultItem } from "./types";

const NO_KEY = "The vault is locked: VAULT_MASTER_KEY is missing or is not 32 bytes of base64.";

export class Vault {
	readonly #db: Db;
	readonly #key: CryptoKey | null;
	#mask: Mask = identity;

	private constructor(db: Db, key: CryptoKey | null) {
		this.#db = db;
		this.#key = key;
	}

	static async open(db: Db, masterKey: string | undefined): Promise<Vault> {
		const vault = new Vault(db, masterKey === undefined ? null : await importMasterKey(masterKey));
		await vault.#rebuild();
		return vault;
	}

	readonly mask: Mask = (text) => this.#mask(text);

	async #rebuild(): Promise<void> {
		this.#mask = this.#key === null ? identity : compileMask(await maskEntries(this.#db, this.#key));
	}

	list(): Promise<VaultItem[]> {
		return listItems(this.#db);
	}

	async add(
		input: AddVaultItem,
		id: string,
		now: number,
	): Promise<Added | { ok: false; status: 503; error: string }> {
		if (this.#key === null) return { ok: false, status: 503, error: NO_KEY };
		const added = await addItem(this.#db, this.#key, input, id, now);
		if (added.ok && added.created) await this.#rebuild();
		return added;
	}

	async remove(name: string): Promise<boolean> {
		const removed = await deleteItem(this.#db, name);
		if (removed) await this.#rebuild();
		return removed;
	}

	async openSecret(name: string, sink: Sink): Promise<Opened> {
		if (this.#key === null) return { ok: false, error: NO_KEY };
		return openSecret(this.#db, this.#key, name, sink);
	}
}
