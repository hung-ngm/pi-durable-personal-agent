import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { applyImmutable } from "@earendil-works/chord/delta";
import {
	ConversationTranscript,
	type ConversationView,
	type EntryLoader,
	type TranscriptItem,
	type TranscriptView,
} from "@earendil-works/pi-durable";
import type {
	ApprovalCard,
	BrowserCard,
	ClientFrame,
	ServerFrame,
	VaultSetup,
} from "../../../shared/contracts";
import { outgoingOf } from "./rows";

export type Outgoing = { id: string; text: string };
export type Gap = Extract<TranscriptItem, { kind: "gap" }>;
export type Mirrored = {
	view?: TranscriptView;
	approvals: ApprovalCard[];
	setups: VaultSetup[];
	outbox: Outgoing[];
	cards?: BrowserCard[];
};

export type ChatMirror = ReturnType<typeof createChatMirror>;

export function createChatMirror(load: EntryLoader) {
	const transcript = new ConversationTranscript(load);
	const decisions = new Map<string, boolean>();
	let latest: ConversationView | undefined;
	let outbox: Outgoing[] = [];
	return {
		resumeFrom: (): number | undefined => transcript.resume?.from,
		outbox: (): Outgoing[] => outbox,
		queueText(id: string, text: string): ClientFrame {
			outbox = [...outbox, { id, text }];
			return { type: "send", id, text };
		},
		dropOutbox(): void {
			outbox = [];
		},
		queueDecision(approvalId: string, allow: boolean): ClientFrame {
			decisions.set(approvalId, allow);
			return { type: "decide", approvalId, allow };
		},
		pendingFrames(): ClientFrame[] {
			return [
				...outbox.map(({ id, text }): ClientFrame => ({ type: "send", id, text })),
				...[...decisions].map(([approvalId, allow]): ClientFrame => ({ type: "decide", approvalId, allow })),
			];
		},
		receive(frame: ServerFrame): Partial<Mirrored> | undefined {
			if (frame.type === "approvals") {
				const pending = new Set(frame.approvals.map((approval) => approval.id));
				for (const approvalId of decisions.keys()) if (!pending.has(approvalId)) decisions.delete(approvalId);
				return { approvals: frame.approvals };
			}
			if (frame.type === "setups") return { setups: frame.setups };
			if (frame.type === "browser") return { cards: frame.cards };
			if (frame.type === "ops" && latest === undefined) return undefined;
			latest = frame.type === "view" ? frame.view : applyImmutable(latest, frame.ops);
			const view = transcript.merge(latest);
			outbox = unplaced(outbox, view);
			return { view, outbox };
		},
		async loadEarlier(): Promise<TranscriptView | undefined> {
			if (latest === undefined) return undefined;
			return transcript.loadEarlier(BACKGROUND_CONTEXT);
		},
		fillGap(gap: Gap): Promise<TranscriptView> {
			return transcript.fillGap(gap, BACKGROUND_CONTEXT);
		},
	};
}

function unplaced(outbox: Outgoing[], view: TranscriptView): Outgoing[] {
	const placed = new Set(
		view.items.map((item) => (item.kind === "entry" ? outgoingOf(item.entry) : undefined)),
	);
	const waiting = outbox.filter((message) => !placed.has(message.id));
	return waiting.length === outbox.length ? outbox : waiting;
}
