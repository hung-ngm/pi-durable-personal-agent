import type { ConversationId } from "@earendil-works/pi-durable";
import type { Db } from "./db";

export type Mode = "chat" | "routine" | "browser";

export type MemorySection = "personal_info" | "profile" | "workstreams";

export const SECTIONS: Record<Mode, readonly MemorySection[]> = {
	chat: ["personal_info", "profile", "workstreams"],
	routine: ["personal_info", "profile"],
	browser: ["personal_info"],
};

export async function setMode(db: Db, conversationId: ConversationId, mode: Mode): Promise<void> {
	await db.run(
		"INSERT INTO conversation_modes (conversation_id, mode) VALUES (?, ?) ON CONFLICT (conversation_id) DO NOTHING",
		conversationId,
		mode,
	);
}

export async function modeOf(db: Db, conversationId: ConversationId): Promise<Mode> {
	const row = await db.get<{ mode: Mode }>(
		"SELECT mode FROM conversation_modes WHERE conversation_id = ?",
		conversationId,
	);
	return row?.mode ?? "chat";
}
