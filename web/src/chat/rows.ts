import type { EntryId, EntryRecord, JsonObject, TranscriptItem } from "@earendil-works/pi-durable";
import { arr, compile, num, obj, opt, type Static, str, unknown } from "@earendil-works/pi-schema";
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
	| { kind: "note"; id: EntryId; text: string }
	| { kind: "summary"; id: EntryId; text: string };
export type Turn =
	| { kind: "row"; key: string; row: Row }
	| { kind: "sending"; key: string; message: Outgoing };

export type Edge = "start" | "earlier";
export type LiveTool = { callId: string; name: string; parked: boolean };
export type Retry = { at: number; error: string };
export type Live = {
	running: boolean;
	thinking: string | undefined;
	tools: LiveTool[];
	streaming: string | undefined;
	retry: Retry | undefined;
	failure: string | undefined;
};

const open = { open: true };
const BlockSchema = obj(
	{ type: str(), id: opt(str()), name: opt(str()), text: opt(str()), thinking: opt(str()) },
	open,
);
const GenerationSchema = obj(
	{
		message: opt(obj({ content: opt(arr(BlockSchema)) }, open)),
		retry: opt(obj({ at: num(), error: str() }, open)),
	},
	open,
);
const SlotSchema = obj({ callId: str(), name: str(), status: str(), output: opt(str()) }, open);
const LiveSchema = obj(
	{
		run: opt(unknown()),
		generation: opt(GenerationSchema),
		tools: opt(arr(SlotSchema)),
		runFailure: opt(obj({ reason: str(), detail: opt(str()) }, open)),
	},
	open,
);
const liveDoc = compile(LiveSchema);
type LiveDoc = Static<typeof LiveSchema>;

const ACTIVE = new Set(["running", "sleeping", "waiting"]);
const IDLE: LiveDoc = {};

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
	const live = liveDoc.check(doc) ? doc : IDLE;
	const parts = live.generation?.message?.content ?? [];
	const strings = (type: string, field: "text" | "thinking") =>
		parts.flatMap((part) => {
			const value = part[field];
			return part.type === type && value !== undefined && value !== "" ? [value] : [];
		});
	const joined = (type: string, field: "text" | "thinking") => {
		const found = strings(type, field);
		return found.length === 0 ? undefined : found.join("");
	};
	const slots = live.tools ?? [];
	const slotted = new Set(slots.map((slot) => slot.callId));
	const working = slots.flatMap((slot) =>
		ACTIVE.has(slot.status) && slot.name !== ""
			? [{ callId: slot.callId, name: slot.name, parked: slot.status !== "running" }]
			: [],
	);
	const calling = parts.flatMap((part) =>
		part.type === "toolCall" && part.name !== undefined && part.name !== "" && !slotted.has(part.id ?? "")
			? [{ callId: part.id ?? "", name: part.name, parked: false }]
			: [],
	);
	const retry = live.generation?.retry;
	const failure = live.runFailure;
	return {
		running: live.run !== undefined,
		thinking: joined("thinking", "thinking"),
		tools: [...working, ...calling],
		streaming: joined("text", "text"),
		retry: retry === undefined ? undefined : { at: retry.at, error: retry.error },
		failure:
			failure === undefined || failure.reason === "aborted"
				? undefined
				: `No answer: ${failure.reason}${failure.detail ? `. ${failure.detail}` : ""}`,
	};
}

const SUMMARY = /<summary>\n?([\s\S]*?)\n?<\/summary>/;

function textOf(messages: NonNullable<EntryRecord["model"]>): string {
	return messages
		.map((message) =>
			message.role !== "user" && message.role !== "assistant"
				? ""
				: typeof message.content === "string"
					? message.content
					: message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""),
		)
		.join("");
}

function rowOf(item: TranscriptItem): Row | undefined {
	if (item.kind === "earlier") return undefined;
	if (item.kind === "gap") return { kind: "gap", gap: item };
	const { entry } = item;
	if (entry.kind === "pi.reset") return { kind: "note", id: entry.id, text: "Context reset" };
	if (entry.kind === "pi.compaction") {
		const text = textOf(entry.model ?? []);
		return { kind: "summary", id: entry.id, text: (SUMMARY.exec(text)?.[1] ?? text).trim() };
	}
	const vaultLine = VAULT_LINES.get(entry.kind);
	if (vaultLine !== undefined)
		return { kind: "note", id: entry.id, text: `${vaultLine} ${handleOf(vaultName(entry.data))}` };
	const messages = (entry.model ?? []).filter(
		(message) => message.role === "user" || message.role === "assistant",
	);
	const text = textOf(messages);
	const role = messages[0]?.role;
	if (text === "" || role === undefined) return undefined;
	const viaTelegram = objectOf(entry.data)?.channel === "telegram";
	return { kind: "message", id: entry.id, role, text, viaTelegram, outgoing: outgoingOf(entry) };
}

function activeOf(items: readonly TranscriptItem[]): readonly TranscriptItem[] {
	const reset = items.findLastIndex((item) => item.kind === "entry" && item.entry.kind === "pi.reset");
	return reset === -1 ? items : items.slice(reset);
}

export function rowsOf(items: readonly TranscriptItem[]): Row[] {
	return activeOf(items).flatMap((item) => rowOf(item) ?? []);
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
	return activeOf(items)[0]?.kind === "earlier" ? "earlier" : "start";
}

export function keyOf(row: Row): string {
	if (row.kind === "gap") return `gap:${row.gap.after}`;
	return row.kind === "message" && row.outgoing !== undefined ? outgoingKey(row.outgoing) : String(row.id);
}
