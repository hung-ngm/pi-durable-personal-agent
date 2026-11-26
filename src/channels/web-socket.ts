import type { Op } from "@earendil-works/chord/delta";
import type { ConversationView } from "@earendil-works/pi-durable";
import type { BrowserCard } from "../agent/browser/tasks";
import type { Inbound } from "../agent/intake";
import type { VaultSetup } from "../agent/vault/types";

export type ApprovalCard = { id: string; tool: string; arguments: string; expiresAt: number };

export type ClientFrame =
	| { type: "send"; id: string; text: string }
	| { type: "decide"; approvalId: string; allow: boolean };
export type ServerFrame =
	| { type: "view"; view: ConversationView }
	| { type: "ops"; ops: readonly Op[] }
	| { type: "approvals"; approvals: ApprovalCard[] }
	| { type: "setups"; setups: VaultSetup[] }
	| { type: "browser"; cards: BrowserCard[] };

const MAX_TEXT = 32_000;

export function parseClientFrame(data: string | ArrayBuffer): Inbound | null {
	if (typeof data !== "string") return null;
	let frame: unknown;
	try {
		frame = JSON.parse(data);
	} catch {
		return null;
	}
	if (typeof frame !== "object" || frame === null) return null;
	const { type, id, text, approvalId, allow } = frame as Record<string, unknown>;
	if (type === "decide") {
		if (typeof approvalId !== "string" || !/^[A-Za-z0-9-]{1,48}$/.test(approvalId)) return null;
		if (typeof allow !== "boolean") return null;
		return { id: `web:decision:${approvalId}`, channel: "web", kind: "decision", approvalId, allow };
	}
	if (type !== "send" || typeof id !== "string" || typeof text !== "string") return null;
	if (!/^[A-Za-z0-9-]{1,64}$/.test(id) || text.trim() === "" || text.length > MAX_TEXT) return null;
	return { id: `web:${id}`, channel: "web", kind: "message", text };
}

export function serverFrame(frame: ServerFrame): string {
	return JSON.stringify(frame);
}
