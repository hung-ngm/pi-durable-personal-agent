import type { EntryId, EntryRecord, TranscriptItem } from "@earendil-works/pi-durable";
import { handleOf } from "../vault/form";
import type { Gap } from "./store";

export type Role = "user" | "assistant";
export type Row =
	| { kind: "gap"; gap: Gap }
	| { kind: "message"; id: EntryId; role: Role; text: string; viaTelegram: boolean }
	| { kind: "note"; id: EntryId; text: string };

export type Edge = "start" | "earlier";
export type Live = { running: boolean; streaming: string | undefined; failure: string | undefined };

const VAULT_LINES: Record<string, string> = {
	"app.vault_saved": "Saved as",
	"app.vault_dismissed": "Dismissed the request for",
};

const field = (value: unknown, key: string): unknown =>
	typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

function vaultName(data: EntryRecord["data"]): string {
	const name = field(data, "name");
	return typeof name === "string" ? name : "";
}

export function liveOf(doc: unknown): Live {
	const content = field(field(field(doc, "generation"), "message"), "content");
	const texts = Array.isArray(content)
		? content.flatMap((block) => {
				const text = field(block, "text");
				return field(block, "type") === "text" && typeof text === "string" ? [text] : [];
			})
		: undefined;
	const failure = field(doc, "runFailure");
	const reason = field(failure, "reason");
	const detail = field(failure, "detail");
	return {
		running: field(doc, "run") !== undefined,
		streaming: texts?.join(""),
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
	const vaultLine = VAULT_LINES[entry.kind];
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
	const viaTelegram = field(entry.data, "channel") === "telegram";
	return { kind: "message", id: entry.id, role, text, viaTelegram };
}

export function rowsOf(items: readonly TranscriptItem[]): Row[] {
	return items.flatMap((item) => rowOf(item) ?? []);
}

export function edgeOf(items: readonly TranscriptItem[]): Edge {
	return items[0]?.kind === "earlier" ? "earlier" : "start";
}

export function newestOf(rows: readonly Row[]): EntryId | undefined {
	return rows.findLast((row) => row.kind === "message" || row.kind === "note")?.id;
}

export function keyOf(row: Row): string {
	return row.kind === "gap" ? `gap:${row.gap.after}` : String(row.id);
}
