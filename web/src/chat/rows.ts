import type { EntryId, EntryRecord, JsonObject, TranscriptItem } from "@earendil-works/pi-durable";
import { handleOf, type VaultEntryKind } from "../../../shared/contracts";
import type { Gap, Outgoing } from "./store";

export type Role = "user" | "assistant";
export type Row =
	| { kind: "gap"; gap: Gap }
	| {
			kind: "message";
			id: EntryId;
			role: Role;
			text: string;
			viaTelegram: boolean;
			outgoing: string | undefined;
	  }
	| { kind: "note"; id: EntryId; text: string };
export type Turn =
	| { kind: "row"; key: string; row: Row }
	| { kind: "sending"; key: string; message: Outgoing };

export type Edge = "start" | "earlier";
export type Live = {
	running: boolean;
	thinking: string | undefined;
	tools: string[];
	streaming: string | undefined;
	failure: string | undefined;
};

const VAULT_LINES = new Map<string, string>(
	Object.entries({
		"app.vault_saved": "Saved as",
		"app.vault_dismissed": "Dismissed the request for",
	} satisfies Record<VaultEntryKind, string>),
);

type Json = JsonObject[string];

const objectOf = (value: Json | undefined): JsonObject | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined;

function vaultName(data: EntryRecord["data"]): string {
	const name = objectOf(data)?.name;
	return typeof name === "string" ? name : "";
}

export function liveOf(doc: JsonObject | undefined): Live {
	const content = objectOf(objectOf(doc?.generation)?.message)?.content;
	const parts = Array.isArray(content)
		? content.flatMap((block) => {
				const part = objectOf(block);
				return part === undefined ? [] : [part];
			})
		: [];
	const strings = (type: string, field: string) =>
		parts.flatMap((part) => {
			const value = part[field];
			return part.type === type && typeof value === "string" && value !== "" ? [value] : [];
		});
	const joined = (type: string, field: string) => {
		const found = strings(type, field);
		return found.length === 0 ? undefined : found.join("");
	};
	const failure = objectOf(doc?.runFailure);
	const reason = failure?.reason;
	const detail = failure?.detail;
	return {
		running: doc?.run !== undefined,
		thinking: joined("thinking", "thinking"),
		tools: strings("toolCall", "name"),
		streaming: joined("text", "text"),
		failure:
			typeof reason === "string"
				? `No answer: ${reason}${typeof detail === "string" && detail !== "" ? `. ${detail}` : ""}`
				: undefined,
	};
}

function rowOf(item: TranscriptItem): Row | undefined {
	if (item.kind === "earlier") return undefined;
	if (item.kind === "gap") return { kind: "gap", gap: item };
	const { entry } = item;
	const vaultLine = VAULT_LINES.get(entry.kind);
	if (vaultLine !== undefined)
		return { kind: "note", id: entry.id, text: `${vaultLine} ${handleOf(vaultName(entry.data))}` };
	const messages = (entry.model ?? []).filter(
		(message) => message.role === "user" || message.role === "assistant",
	);
	const text = messages
		.map((message) =>
			typeof message.content === "string"
				? message.content
				: message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""),
		)
		.join("");
	const role = messages[0]?.role;
	if (text === "" || role === undefined) return undefined;
	const viaTelegram = objectOf(entry.data)?.channel === "telegram";
	return { kind: "message", id: entry.id, role, text, viaTelegram, outgoing: outgoingOf(entry) };
}

export function rowsOf(items: readonly TranscriptItem[]): Row[] {
	return items.flatMap((item) => rowOf(item) ?? []);
}

const outgoingKey = (outgoing: string) => `out:${outgoing}`;

export function outgoingOf(entry: EntryRecord): string | undefined {
	const inbound = objectOf(entry.data)?.inbound;
	return typeof inbound === "string" && inbound.startsWith("web:") ? inbound.slice("web:".length) : undefined;
}

export function turnsOf(rows: readonly Row[], sending: readonly Outgoing[]): Turn[] {
	return [
		...rows.map((row): Turn => ({ kind: "row", key: keyOf(row), row })),
		...sending.map((message): Turn => ({ kind: "sending", key: outgoingKey(message.id), message })),
	];
}

export function edgeOf(items: readonly TranscriptItem[]): Edge {
	return items[0]?.kind === "earlier" ? "earlier" : "start";
}

export function keyOf(row: Row): string {
	if (row.kind === "gap") return `gap:${row.gap.after}`;
	return row.kind === "message" && row.outgoing !== undefined ? outgoingKey(row.outgoing) : String(row.id);
}
