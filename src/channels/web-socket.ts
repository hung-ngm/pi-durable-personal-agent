import type { Op } from "@earendil-works/chord/delta";
import type { ConversationView } from "@earendil-works/pi-durable";
import type { Inbound } from "../agent/intake";

export type ClientFrame = { type: "send"; id: string; text: string };
export type ServerFrame = { type: "view"; view: ConversationView } | { type: "ops"; ops: readonly Op[] };

const MAX_TEXT = 32_000;

/** A client frame as an Inbound, or null for anything malformed. */
export function parseClientFrame(data: string | ArrayBuffer): Inbound | null {
	if (typeof data !== "string") return null;
	let frame: unknown;
	try {
		frame = JSON.parse(data);
	} catch {
		return null;
	}
	if (typeof frame !== "object" || frame === null) return null;
	const { type, id, text } = frame as Record<string, unknown>;
	if (type !== "send" || typeof id !== "string" || typeof text !== "string") return null;
	if (!/^[A-Za-z0-9-]{1,64}$/.test(id) || text.trim() === "" || text.length > MAX_TEXT) return null;
	return { id: `web:${id}`, channel: "web", kind: "message", text };
}

export function serverFrame(frame: ServerFrame): string {
	return JSON.stringify(frame);
}
