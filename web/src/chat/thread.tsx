import type { EntryId, EntryRecord, TranscriptItem, TranscriptView } from "@earendil-works/pi-durable";
import { memo, useCallback, useRef } from "react";
import type { BrowserCard } from "../../../src/agent/browser/tasks";
import type { VaultSetup } from "../../../src/agent/vault/types";
import type { ApprovalCard } from "../../../src/channels/web-socket";
import { BrowserCardView } from "../browser/card";
import { store, useStore } from "../lib/store";
import { handleOf, VaultSetupCard } from "../vault/page";
import { Markdown } from "./markdown";
import { chat, type Gap, type Outgoing } from "./store";

type Role = "user" | "assistant";
type Row =
	| { kind: "start" }
	| { kind: "earlier" }
	| { kind: "gap"; gap: Gap }
	| { kind: "message"; id: EntryId; role: Role; text: string; viaTelegram: boolean }
	| { kind: "note"; id: EntryId; text: string };

type Scroll = { atBottom: boolean; readTo?: EntryId };

const BAND_PX = 600;
const BOTTOM_PX = 4;

const scroll = store<Scroll>({ atBottom: true });

const VAULT_LINES: Record<string, string> = {
	"app.vault_saved": "Saved as",
	"app.vault_dismissed": "Dismissed the request for",
};

function vaultName(data: EntryRecord["data"]): string {
	return typeof data === "object" && data !== null && !Array.isArray(data) && typeof data.name === "string"
		? data.name
		: "";
}

const field = (value: unknown, key: string): unknown =>
	typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

type Live = { running: boolean; streaming: string | undefined; failure: string | undefined };

function liveOf(doc: unknown): Live {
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
	if (item.kind === "earlier") return item;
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

function rowsOf(items: readonly TranscriptItem[]): Row[] {
	const rows = items.flatMap((item) => rowOf(item) ?? []);
	return items[0]?.kind === "earlier" ? rows : [{ kind: "start" }, ...rows];
}

function newestMessage(rows: readonly Row[]): EntryId | undefined {
	return rows.findLast((row) => row.kind === "message" || row.kind === "note")?.id;
}

function keyOf(row: Row): string {
	switch (row.kind) {
		case "start":
		case "earlier":
			return row.kind;
		case "gap":
			return `gap:${row.gap.after}`;
		case "message":
		case "note":
			return String(row.id);
	}
}

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

function inBand(sentinel: Element, scroller: Element): boolean {
	return sentinel.getBoundingClientRect().bottom > scroller.getBoundingClientRect().top - BAND_PX;
}

function watchSentinel(sentinel: HTMLElement | null): (() => void) | undefined {
	const scroller = sentinel?.closest(".log");
	if (sentinel === null || scroller == null) return undefined;
	let pulling = false;
	const pull = async () => {
		if (pulling) return;
		pulling = true;
		try {
			while (sentinel.isConnected && inBand(sentinel, scroller)) {
				const before = chat.get().view?.items;
				await chat.loadEarlier();
				await nextFrame();
				if (chat.get().view?.items === before) break;
			}
		} catch {
		} finally {
			pulling = false;
		}
	};
	const observer = new IntersectionObserver(
		(seen) => seen.some((each) => each.isIntersecting) && void pull(),
		{
			root: scroller,
			rootMargin: `${BAND_PX}px 0px 0px 0px`,
		},
	);
	observer.observe(sentinel);
	return () => observer.disconnect();
}

function holdReader(scroller: HTMLDivElement, newest: () => EntryId | undefined): () => void {
	const column = scroller.firstElementChild;
	if (column === null) return () => undefined;
	let anchor: Element | undefined;
	let anchorTop = 0;
	const pick = () => {
		const top = scroller.getBoundingClientRect().top;
		anchor = [...column.children].find(
			(row) => !row.classList.contains("log-edge") && row.getBoundingClientRect().bottom > top,
		);
		anchorTop = anchor?.getBoundingClientRect().top ?? 0;
	};
	const onScroll = () => {
		pick();
		const atBottom = -scroller.scrollTop < BOTTOM_PX;
		const previous = scroll.get();
		if (atBottom === previous.atBottom && !atBottom) return;
		const readTo = atBottom || previous.atBottom ? newest() : previous.readTo;
		scroll.set(readTo === undefined ? { atBottom } : { atBottom, readTo });
	};
	const resized = new ResizeObserver(() => {
		if (!scroll.get().atBottom && anchor?.isConnected) {
			const moved = anchor.getBoundingClientRect().top - anchorTop;
			if (Math.abs(moved) > 0.5) scroller.scrollTop += moved;
		}
		pick();
	});
	resized.observe(column);
	resized.observe(scroller);
	scroller.addEventListener("scroll", onScroll, { passive: true });
	pick();
	return () => {
		resized.disconnect();
		scroller.removeEventListener("scroll", onScroll);
	};
}

export function ChatLog({
	hidden,
	view,
	waiting,
	cards,
	approvals,
	setups,
}: {
	hidden: boolean;
	view: TranscriptView | undefined;
	waiting: Outgoing[];
	cards: BrowserCard[] | undefined;
	approvals: ApprovalCard[];
	setups: VaultSetup[];
}) {
	const scroller = useRef<HTMLDivElement | null>(null);
	const newest = useRef<EntryId | undefined>(undefined);
	const { atBottom, readTo } = useStore(scroll);
	const rows = view === undefined ? [] : rowsOf(view.items);
	newest.current = newestMessage(rows);

	const { running, streaming, failure } = liveOf(view?.docs["pi.live"]);
	const unread =
		!atBottom &&
		((newest.current !== undefined && (readTo === undefined || newest.current > readTo)) || !!streaming);

	const attach = useCallback((element: HTMLDivElement | null) => {
		scroller.current = element;
		if (element === null) return undefined;
		return holdReader(element, () => newest.current);
	}, []);
	const toBottom = () => scroller.current?.scrollTo({ top: 0, behavior: "smooth" });
	const empty = view !== undefined && rows.length === 1 && rows[0]?.kind === "start" && waiting.length === 0;

	return (
		<div className="log-frame" hidden={hidden}>
			<div className="log" ref={attach}>
				<div className="log-column">
					{view === undefined ? null : empty ? (
						<p className="empty">Say something to start.</p>
					) : (
						rows.map((row) => <RowView key={keyOf(row)} row={row} />)
					)}
					{running && streaming === undefined && <p className="thinking">Thinking</p>}
					{streaming && (
						<div className="msg assistant">
							<Markdown text={streaming} streaming />
						</div>
					)}
					{failure !== undefined && !running && <p className="msg failure">{failure}</p>}
					{waiting.map((message) => (
						<div key={message.id} className="msg user pending">
							{message.text}
						</div>
					))}
					{cards?.map((card) => (
						<BrowserCardView key={card.id} card={card} />
					))}
					{approvals.map((approval) => (
						<Approval key={approval.id} approval={approval} />
					))}
					{setups.map((setup) => (
						<VaultSetupCard key={setup.id} setup={setup} />
					))}
				</div>
			</div>
			{unread && (
				<button type="button" className="pill" onClick={toBottom}>
					New messages ↓
				</button>
			)}
		</div>
	);
}

const sameRow = (a: { row: Row }, b: { row: Row }) =>
	keyOf(a.row) === keyOf(b.row) &&
	(a.row.kind !== "gap" || (b.row.kind === "gap" && a.row.gap === b.row.gap));

const RowView = memo(function RowView({ row }: { row: Row }) {
	switch (row.kind) {
		case "start":
			return <p className="log-edge">Start of conversation</p>;
		case "earlier":
			return (
				<p className="log-edge" ref={watchSentinel}>
					<button
						type="button"
						className="quiet"
						onClick={() => void chat.loadEarlier().catch(() => undefined)}
					>
						Load earlier
					</button>
				</p>
			);
		case "gap":
			return (
				<p className="log-edge">
					<button
						type="button"
						className="quiet"
						onClick={() => void chat.fillGap(row.gap).catch(() => undefined)}
					>
						Show missed messages
					</button>
				</p>
			);
		case "note":
			return <p className="msg note">{row.text}</p>;
		case "message":
			return (
				<div className={`msg ${row.role}`}>
					{row.role === "assistant" ? <Markdown text={row.text} /> : row.text}
					{row.viaTelegram && <span className="via">via Telegram</span>}
				</div>
			);
	}
}, sameRow);

function Approval({ approval }: { approval: ApprovalCard }) {
	return (
		<section className="card approval" aria-label="Approval request">
			<p>
				Approve <strong>{approval.tool}</strong>?
			</p>
			<pre>{approval.arguments}</pre>
			<p className="muted">
				New messages wait until you decide. Expires at {new Date(approval.expiresAt).toLocaleTimeString()}.
			</p>
			<div className="actions">
				<button type="button" onClick={() => chat.decide(approval.id, true)}>
					Approve
				</button>
				<button type="button" className="quiet" onClick={() => chat.decide(approval.id, false)}>
					Deny
				</button>
			</div>
		</section>
	);
}
