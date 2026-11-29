import type { VaultItem } from "../../../shared/contracts";
import type { Db } from "../db";
import { importMasterKey } from "./crypto";
import { compileMask, identity, type Mask, type MaskEntry } from "./mask";
import {
	type Added,
	addItem,
	deleteItem,
	itemSecrets,
	listItems,
	maskEntries,
	type Opened,
	openSecret,
} from "./store";
import type { AddVaultItem, Sink, SinkKind } from "./types";

const NO_KEY = "The vault is locked: VAULT_MASTER_KEY is missing or is not 32 bytes of base64.";

export class Vault {
	readonly #db: Db;
	readonly #key: CryptoKey | null;
	readonly #sinks: SinkKind[] = ["browser", "sandbox"];
	readonly #removed: MaskEntry[] = [];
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

	allowDevSink(): void {
		if (!this.#sinks.includes("dev")) this.#sinks.push("dev");
	}

	readonly mask: Mask = Object.assign((text: string) => this.#mask(text), {
		stream: () => this.#mask.stream(),
	});

	async #rebuild(): Promise<void> {
		if (this.#key === null) return;
		this.#mask = compileMask([...(await maskEntries(this.#db, this.#key)), ...this.#removed]);
	}

	list(): Promise<VaultItem[]> {
		return listItems(this.#db);
	}

	async add(
		input: AddVaultItem,
		id: string,
		now: number,
	): Promise<Added | { ok: false; code: "locked"; error: string }> {
		if (this.#key === null) return { ok: false, code: "locked", error: NO_KEY };
		const added = await addItem(this.#db, this.#key, input, id, now);
		if (added.ok && added.created) await this.#rebuild();
		return added;
	}

	async remove(name: string): Promise<boolean> {
		const secrets = this.#key === null ? [] : await itemSecrets(this.#db, this.#key, name);
		const removed = await deleteItem(this.#db, name);
		if (removed) {
			this.#removed.push(...secrets);
			await this.#rebuild();
		}
		return removed;
	}

	async openSecret(name: string, sink: Sink): Promise<Opened> {
		if (this.#key === null) return { ok: false, error: NO_KEY };
		return openSecret(this.#db, this.#key, name, sink, this.#sinks);
	}
}
