import type { Op } from "@earendil-works/chord/delta";
import type { ConversationView, EntryRecord } from "@earendil-works/pi-durable";
import type { BrowserCard } from "./browser";
import type { ChannelId } from "./common";
import type { VaultSetup } from "./vault";

export const MAX_TEXT = 32_000;

export const MESSAGE_ENTRY = "app.message";

export type MessageEntryData = { inbound: `${ChannelId}:${string}`; channel: ChannelId };

export type ApprovalCard = { id: string; tool: string; arguments: string; expiresAt: number };

export type ClientFrame =
	| { type: "send"; id: string; text: string }
	| { type: "decide"; approvalId: string; allow: boolean };

export type ServerFrame =
	| { type: "view"; view: ConversationView }
	| { type: "ops"; ops: readonly Op[] }
	| { type: "state"; approvals: ApprovalCard[]; setups: VaultSetup[]; cards: BrowserCard[] };

export type EntryPage = { entries: EntryRecord[]; more: boolean };
