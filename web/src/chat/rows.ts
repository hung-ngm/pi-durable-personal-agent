import type { EntryId, EntryRecord, JsonObject, TranscriptItem } from "@earendil-works/pi-durable";
import { handleOf } from "../../../shared/contracts";
import type { Gap } from "./store";

export type Role = "user" | "assistant";
export type Row =
	| { kind: "gap"; gap: Gap }
	| { kind: "message"; id: EntryId; role: Role; text: string; viaTelegram: boolean }
	| { kind: "note"; id: EntryId; text: string };

export type Edge = "start" | "earlier";
export type Live = {
	running: boolean;
	thinking: string | undefined;
	tools: string[];
	streaming: string | undefined;
	failure: string | undefined;
};

const VAULT_LINES = new Map([
	["app.vault_saved", "Saved as"],
	["app.vault_dismissed", "Dismissed the request for"],
]);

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
			return part.type === type && typeof value === "string" ? [value] : [];
		});
	const joined = (type: string, field: string) => {
		const found = strings(type, field);
		return found.length === 0 ? undefined : found.join("");
	};
	const streaming = joined("text", "text");
	const failure = objectOf(doc?.runFailure);
	const reason = failure?.reason;
	const detail = failure?.detail;
	return {
		running: doc?.run !== undefined,
		thinking: joined("thinking", "thinking"),
		tools: strings("toolCall", "name"),
		streaming: streaming === "" ? undefined : streaming,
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
	return { kind: "message", id: entry.id, role, text, viaTelegram };
}

export function rowsOf(items: readonly TranscriptItem[]): Row[] {
	return items.flatMap((item) => rowOf(item) ?? []);
}

export function edgeOf(items: readonly TranscriptItem[]): Edge {
	return items[0]?.kind === "earlier" ? "earlier" : "start";
}

export function keyOf(row: Row): string {
	return row.kind === "gap" ? `gap:${row.gap.after}` : String(row.id);
}
