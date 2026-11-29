import type { VaultItem, VaultKind, VaultPayload } from "../../../shared/contracts";
import type { Db } from "../db";
import { type Bound, open, seal } from "./crypto";
import type { MaskEntry } from "./mask";
import { canonicalOrigin, hintOf, parsePayload, secretValues } from "./parse";
import type { SetupRow } from "./setups";
import type { AddVaultItem, Sink, SinkKind, VaultError } from "./types";

type ItemRow = Omit<VaultItem, "origins"> & { origins: string };

type SecretRow = ItemRow & { ciphertext: string };

export type Added =
	| { ok: true; item: VaultItem; created: boolean; setup: SetupRow | undefined }
	| { ok: false; code: Exclude<VaultError, "locked">; error: string };

export type Opened = { ok: true; payload: VaultPayload } | { ok: false; error: string };

const ITEM_COLUMNS = "id, name, kind, label, hint, origins";

function parsedJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function originsOf(stored: string): string[] {
	const parsed = parsedJson(stored);
	return Array.isArray(parsed) ? parsed.filter((origin) => typeof origin === "string") : [];
}

const itemOf = (row: ItemRow): VaultItem => ({ ...row, origins: originsOf(row.origins) });

export async function listItems(db: Pick<Db, "all">): Promise<VaultItem[]> {
	const rows = await db.all<ItemRow>(`SELECT ${ITEM_COLUMNS} FROM vault_items ORDER BY name`);
	return rows.map(itemOf);
}

export async function deleteItem(db: Db, name: string): Promise<boolean> {
	return (await db.runCounted("DELETE FROM vault_items WHERE name = ?", name)) === 1;
}

export async function addItem(
	db: Db,
	key: CryptoKey,
	input: AddVaultItem,
	id: string,
	now: number,
): Promise<Added> {
	const kind: VaultKind = input.payload.kind;
	const origins = JSON.stringify(input.origins);
	const bound: Bound = { id, name: input.name, kind, origins };
	const ciphertext = await seal(key, bound, JSON.stringify(input.payload));
	const hint = hintOf(input.payload);
	return db.transaction(async (tx) => {
		const setup =
			input.setupId === undefined
				? undefined
				: await tx.get<SetupRow>(
						"SELECT id, conversation_id AS conversationId, channel, status, item_name AS itemName FROM vault_setups WHERE id = ?",
						input.setupId,
					);
		if (input.setupId !== undefined && setup === undefined)
			return { ok: false, code: "invalid", error: "setupId names no setup request." };
		if (setup?.status === "saved" && setup.itemName !== null) {
			const saved = await tx.get<ItemRow>(
				`SELECT ${ITEM_COLUMNS} FROM vault_items WHERE name = ?`,
				setup.itemName,
			);
			if (saved !== undefined) return { ok: true, item: itemOf(saved), created: false, setup };
		}
		if (setup !== undefined && setup.status !== "pending")
			return { ok: false, code: "conflict", error: "That setup request is closed." };
		const inserted = await tx.runCounted(
			`INSERT INTO vault_items (id, name, kind, label, hint, origins, ciphertext, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (name) DO NOTHING`,
			id,
			input.name,
			kind,
			input.label,
			hint,
			origins,
			ciphertext,
			now,
		);
		if (inserted === 0) return { ok: false, code: "conflict", error: `name ${input.name} is taken.` };
		if (setup !== undefined)
			await tx.run(
				"UPDATE vault_setups SET status = 'saved', item_name = ?, closed_at = ? WHERE id = ? AND status = 'pending'",
				input.name,
				now,
				setup.id,
			);
		const item = { id, name: input.name, kind, label: input.label, hint, origins: input.origins };
		return { ok: true, item, created: true, setup };
	});
}

async function decrypted(
	db: Pick<Db, "get">,
	key: CryptoKey,
	name: string,
): Promise<{ item: VaultItem; payload: VaultPayload } | undefined> {
	const row = await db.get<SecretRow>(
		`SELECT ${ITEM_COLUMNS}, ciphertext FROM vault_items WHERE name = ?`,
		name,
	);
	return row === undefined ? undefined : decryptedRow(key, row);
}

async function decryptedRow(
	key: CryptoKey,
	row: SecretRow,
): Promise<{ item: VaultItem; payload: VaultPayload } | undefined> {
	const plain = await open(key, row, row.ciphertext);
	const payload = plain === null ? null : parsePayload(parsedJson(plain));
	if (payload === null || payload.kind !== row.kind) return undefined;
	return { item: itemOf(row), payload };
}

export async function openSecret(
	db: Pick<Db, "get">,
	key: CryptoKey,
	name: string,
	sink: Sink,
	sinks: readonly SinkKind[],
): Promise<Opened> {
	if (!sinks.includes(sink.kind))
		return { ok: false, error: `A ${sink.kind} sink cannot open vault secrets.` };
	const origin = canonicalOrigin(sink.origin);
	if (origin === null) return { ok: false, error: `${sink.origin} is not an exact https origin.` };
	const found = await decrypted(db, key, name);
	if (found === undefined) return { ok: false, error: `There is no readable vault secret ${name}.` };
	if (!found.item.origins.includes(origin))
		return { ok: false, error: `${origin} is not on the allowlist of ${name}.` };
	return { ok: true, payload: found.payload };
}

export async function maskEntries(db: Pick<Db, "all">, key: CryptoKey): Promise<MaskEntry[]> {
	const rows = await db.all<SecretRow>(`SELECT ${ITEM_COLUMNS}, ciphertext FROM vault_items ORDER BY name`);
	const found = await Promise.all(rows.map((row) => decryptedRow(key, row)));
	return found.flatMap((item) =>
		item === undefined ? [] : [{ name: item.item.name, ...secretValues(item.payload) }],
	);
}

export async function itemSecrets(db: Pick<Db, "get">, key: CryptoKey, name: string): Promise<MaskEntry[]> {
	const found = await decrypted(db, key, name);
	return found === undefined ? [] : [{ name, ...secretValues(found.payload) }];
}
