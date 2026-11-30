import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, type DocumentReader, defineDoc, type Tx } from "@earendil-works/pi-durable";
import type { Db } from "./db";

export type Mode = "chat" | "routine" | "browser";

export type MemorySection = "personal_info" | "profile" | "workstreams";

export const SECTIONS: Record<Mode, readonly MemorySection[]> = {
	chat: ["personal_info", "profile", "workstreams"],
	routine: ["personal_info", "profile"],
	browser: ["personal_info"],
};

const ConversationMode = defineDoc<{ mode: Mode }>({
	kind: "app.mode",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ mode: "chat" }),
	checkpointWhen: () => true,
});

export async function setMode(tx: Tx, conversationId: ConversationId, mode: Mode): Promise<void> {
	const doc = await tx.doc(ConversationMode, conversationId);
	if (doc.mode !== mode) doc.mode = mode;
}

export async function modeOf(
	db: Db,
	read: DocumentReader,
	conversationId: ConversationId,
	context: Context,
): Promise<Mode> {
	const doc = await read.snapshot(ConversationMode, conversationId, context);
	if (doc !== undefined) return doc.mode;
	const row = await db.get<{ mode: Mode }>(
		"SELECT mode FROM conversation_modes WHERE conversation_id = ?",
		conversationId,
	);
	return row?.mode ?? "chat";
}
