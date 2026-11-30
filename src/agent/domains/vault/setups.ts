import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import {
	type ChannelId,
	handleOf,
	type VaultEntryData,
	type VaultEntryKind,
	type VaultItem,
	type VaultSetup,
} from "../../../../shared/contracts";
import type { Db } from "../../core/db";
import type { ReplyInput } from "../../core/reply";

export type SetupStatus = "pending" | "saved" | "dismissed";

export type SetupRow = {
	id: string;
	conversationId: ConversationId;
	channel: ChannelId;
	status: SetupStatus;
	itemName: string | null;
};

export type SetupRequest = VaultSetup & { conversationId: ConversationId; channel: ChannelId };

const SETUP_COLUMNS = "id, kind, name, label, origin";

export async function requestSetup(
	db: Db,
	request: SetupRequest,
	now: number,
): Promise<VaultSetup | "exists"> {
	return db.transaction(async (tx) => {
		if ((await tx.get("SELECT 1 FROM vault_items WHERE name = ?", request.name)) !== undefined)
			return "exists";
		const pending = await tx.get<{ id: string }>(
			"SELECT id FROM vault_setups WHERE name = ? AND status = 'pending'",
			request.name,
		);
		const id = pending?.id ?? request.id;
		await tx.run(
			`INSERT INTO vault_setups (id, conversation_id, channel, kind, name, label, origin, status, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
			ON CONFLICT (id) DO UPDATE SET conversation_id = excluded.conversation_id, channel = excluded.channel,
				kind = excluded.kind, label = excluded.label, origin = excluded.origin
			WHERE vault_setups.status = 'pending'`,
			id,
			request.conversationId,
			request.channel,
			request.kind,
			request.name,
			request.label,
			request.origin,
			now,
		);
		return { id, kind: request.kind, name: request.name, label: request.label, origin: request.origin };
	});
}

export function pendingSetups(db: Pick<Db, "all">, channel: ChannelId): Promise<VaultSetup[]> {
	return db.all<VaultSetup>(
		`SELECT ${SETUP_COLUMNS} FROM vault_setups WHERE status = 'pending' AND channel = ? ORDER BY created_at`,
		channel,
	);
}

export function pendingSetup(db: Pick<Db, "get">, id: string): Promise<VaultSetup | undefined> {
	return db.get<VaultSetup>(
		`SELECT ${SETUP_COLUMNS} FROM vault_setups WHERE id = ? AND status = 'pending'`,
		id,
	);
}

export async function dismissSetup(
	db: Db,
	id: string,
	now: number,
): Promise<(SetupRow & { name: string }) | undefined> {
	return db.transaction(async (tx) => {
		const moved = await tx.runCounted(
			"UPDATE vault_setups SET status = 'dismissed', closed_at = ? WHERE id = ? AND status = 'pending'",
			now,
			id,
		);
		if (moved === 0) return undefined;
		return tx.get<SetupRow & { name: string }>(
			"SELECT id, conversation_id AS conversationId, channel, status, item_name AS itemName, name FROM vault_setups WHERE id = ?",
			id,
		);
	});
}

export type FollowUp = Required<Pick<ReplyInput, "requestId" | "content" | "entry">>;

export type SetupFollowUpDeps = {
	conversation(id: ConversationId): Promise<Conversation | undefined>;
	submitInput(conversation: Conversation, channel: ChannelId, input: FollowUp): Promise<void>;
};

async function setupFollowUp(
	deps: SetupFollowUpDeps,
	setup: SetupRow,
	kind: VaultEntryKind,
	name: string,
	content: string,
): Promise<void> {
	const conversation = await deps.conversation(setup.conversationId);
	if (conversation === undefined) return;
	await deps.submitInput(conversation, setup.channel, {
		requestId: `vault-setup:${setup.id}`,
		content,
		entry: { kind, data: { setupId: setup.id, name, channel: setup.channel } satisfies VaultEntryData },
	});
}

export function setupSaved(deps: SetupFollowUpDeps, setup: SetupRow, item: VaultItem): Promise<void> {
	const origins =
		item.origins.length === 0 ? "no origins, so it cannot be used yet" : item.origins.join(", ");
	return setupFollowUp(
		deps,
		setup,
		"app.vault_saved",
		item.name,
		`The owner saved ${handleOf(item.name)} for ${origins}.`,
	);
}

export function setupDismissed(deps: SetupFollowUpDeps, setup: SetupRow & { name: string }): Promise<void> {
	return setupFollowUp(
		deps,
		setup,
		"app.vault_dismissed",
		setup.name,
		`The owner dismissed the request to store ${handleOf(setup.name)}. Do not ask for it again unless the owner asks.`,
	);
}
