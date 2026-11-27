import type { Op } from "@earendil-works/chord/delta";
import type { ConversationView, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import { bool, compile, lit, obj, type Static, str, union } from "@earendil-works/pi-schema";
import type { BrowserCard } from "../agent/browser/tasks";
import type { Inbound } from "../agent/intake";
import type { VaultSetup } from "../agent/vault/types";

export type ApprovalCard = { id: string; tool: string; arguments: string; expiresAt: number };

const ClientFrameSchema = union([
	obj({ type: lit("send"), id: str(), text: str() }, { open: true }),
	obj({ type: lit("decide"), approvalId: str(), allow: bool() }, { open: true }),
]);

const clientFrame = compile(ClientFrameSchema);

export type ClientFrame = Static<typeof ClientFrameSchema>;
export type ServerFrame =
	| { type: "view"; view: ConversationView }
	| { type: "ops"; ops: readonly Op[] }
	| { type: "approvals"; approvals: ApprovalCard[] }
	| { type: "setups"; setups: VaultSetup[] }
	| { type: "browser"; cards: BrowserCard[] };

export type EntryPage = { entries: EntryRecord[]; more: boolean };
export type EntryPageQuery =
	| { order: "descending"; maxEntryId: EntryId }
	| { order: "ascending"; minEntryId: EntryId; maxEntryId: EntryId };

const isEntryId = (value: number): value is EntryId => Number.isSafeInteger(value) && value >= 0;

function entryId(raw: string | null): EntryId | undefined {
	if (raw === null || !/^\d{1,16}$/.test(raw)) return undefined;
	const value = Number(raw);
	return isEntryId(value) ? value : undefined;
}

export function parseEntryQuery(params: URLSearchParams): EntryPageQuery | null {
	const keys = [...params.keys()];
	const order = params.get("order");
	const maxEntryId = entryId(params.get("max"));
	if (maxEntryId === undefined || new Set(keys).size !== keys.length) return null;
	if (order === "descending" && keys.length === 2) return { order, maxEntryId };
	const minEntryId = entryId(params.get("min"));
	if (order === "ascending" && keys.length === 3 && minEntryId !== undefined && minEntryId <= maxEntryId)
		return { order, minEntryId, maxEntryId };
	return null;
}

export function parseFrom(params: URLSearchParams): { from?: EntryId } | null {
	const raw = params.get("from");
	if (raw === null) return {};
	const from = entryId(raw);
	return from === undefined ? null : { from };
}

const MAX_TEXT = 32_000;

export function parseClientFrame(data: string | ArrayBuffer): Inbound | null {
	if (typeof data !== "string") return null;
	let frame: unknown;
	try {
		frame = JSON.parse(data);
	} catch {
		return null;
	}
	if (!clientFrame.check(frame)) return null;
	if (frame.type === "decide") {
		const { approvalId, allow } = frame;
		if (!/^[A-Za-z0-9-]{1,48}$/.test(approvalId)) return null;
		return { id: `web:decision:${approvalId}`, channel: "web", kind: "decision", approvalId, allow };
	}
	const { id, text } = frame;
	if (!/^[A-Za-z0-9-]{1,64}$/.test(id) || text.trim() === "" || text.length > MAX_TEXT) return null;
	return { id: `web:${id}`, channel: "web", kind: "message", text };
}

export function serverFrame(frame: ServerFrame): string {
	return JSON.stringify(frame);
}
