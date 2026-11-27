import type { EntryId, TranscriptView } from "@earendil-works/pi-durable";
import { Alert, AlertDescription } from "@web/components/ui/alert";
import { Bubble, BubbleContent } from "@web/components/ui/bubble";
import { Button } from "@web/components/ui/button";
import { Marker, MarkerContent } from "@web/components/ui/marker";
import { Message, MessageContent, MessageFooter } from "@web/components/ui/message";
import {
	MessageScroller,
	MessageScrollerButton,
	MessageScrollerContent,
	MessageScrollerItem,
	MessageScrollerProvider,
	MessageScrollerViewport,
} from "@web/components/ui/message-scroller";
import { ArrowDownIcon, CircleAlertIcon } from "lucide-react";
import { memo, type ReactNode, type UIEvent } from "react";
import type { BrowserCard } from "../../../src/agent/browser/tasks";
import type { VaultSetup } from "../../../src/agent/vault/types";
import type { ApprovalCard } from "../../../src/channels/web-socket";
import { BrowserCardView } from "../browser/card";
import { viewer } from "../browser/live-view";
import { store, useStore } from "../lib/store";
import { VaultSetupCard } from "../vault/setup-card";
import { Approval } from "./approval";
import { Markdown } from "./markdown";
import { type Edge, edgeOf, keyOf, liveOf, newestOf, type Row, rowsOf } from "./rows";
import { chat, type Outgoing } from "./store";

type Scroll = { atBottom: boolean; readTo?: EntryId };

const BAND_PX = 600;
const BOTTOM_PX = 4;
const VIEWPORT = "[data-slot=message-scroller-viewport]";

const scroll = store<Scroll>({ atBottom: true });

function newestNow(): EntryId | undefined {
	const items = chat.get().view?.items;
	return items === undefined ? undefined : newestOf(rowsOf(items));
}

function onScroll(event: UIEvent<HTMLDivElement>) {
	const viewport = event.currentTarget;
	if (viewport.clientHeight === 0) return;
	const atBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < BOTTOM_PX;
	const previous = scroll.get();
	if (atBottom === previous.atBottom && !atBottom) return;
	const readTo = atBottom || previous.atBottom ? newestNow() : previous.readTo;
	if (atBottom === previous.atBottom && readTo === previous.readTo) return;
	scroll.set(readTo === undefined ? { atBottom } : { atBottom, readTo });
}

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

function inBand(sentinel: Element, viewport: Element): boolean {
	return sentinel.getBoundingClientRect().bottom > viewport.getBoundingClientRect().top - BAND_PX;
}

function watchSentinel(sentinel: HTMLElement | null): (() => void) | undefined {
	const viewport = sentinel?.closest(VIEWPORT);
	if (sentinel === null || viewport == null) return undefined;
	let pulling = false;
	const pull = async () => {
		if (pulling) return;
		pulling = true;
		try {
			while (sentinel.isConnected && inBand(sentinel, viewport)) {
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
		{ root: viewport, rootMargin: `${BAND_PX}px 0px 0px 0px` },
	);
	observer.observe(sentinel);
	return () => observer.disconnect();
}

export function Thread({
	view,
	waiting,
	cards,
	approvals,
	setups,
}: {
	view: TranscriptView | undefined;
	waiting: Outgoing[];
	cards: BrowserCard[] | undefined;
	approvals: ApprovalCard[];
	setups: VaultSetup[];
}) {
	const { atBottom, readTo } = useStore(scroll);
	const shown = useStore(viewer);
	const browserFull = shown.kind !== "closed" && shown.full;
	const rows = view === undefined ? [] : rowsOf(view.items);
	const newest = newestOf(rows);
	const { running, streaming, failure } = liveOf(view?.docs["pi.live"]);
	const unread =
		!atBottom && ((newest !== undefined && (readTo === undefined || newest > readTo)) || !!streaming);
	const empty =
		view !== undefined && rows.length === 0 && edgeOf(view.items) === "start" && waiting.length === 0;

	return (
		<MessageScrollerProvider autoScroll>
			<MessageScroller className="min-h-0 flex-1">
				<MessageScrollerViewport
					preserveScrollOnPrepend
					onScroll={onScroll}
					data-browser-full={browserFull || undefined}
					className="data-browser-full:contain-none data-browser-full:mask-none"
				>
					{view !== undefined && !empty && <EdgeRow edge={edgeOf(view.items)} />}
					<MessageScrollerContent className="py-4">
						{empty && (
							<Item>
								<p className="m-auto py-10 text-muted-foreground">Say something to start.</p>
							</Item>
						)}
						{rows.map((row) => (
							<Item key={keyOf(row)} id={row.kind === "gap" ? undefined : String(row.id)}>
								<RowView row={row} />
							</Item>
						))}
						{running && streaming === undefined && (
							<Item>
								<Marker>
									<MarkerContent className="shimmer">Thinking</MarkerContent>
								</Marker>
							</Item>
						)}
						{streaming && (
							<Item id="live">
								<Message>
									<MessageContent>
										<Markdown text={streaming} streaming />
									</MessageContent>
								</Message>
							</Item>
						)}
						{failure !== undefined && !running && (
							<Item>
								<Alert variant="destructive">
									<CircleAlertIcon />
									<AlertDescription>{failure}</AlertDescription>
								</Alert>
							</Item>
						)}
						{waiting.map((message) => (
							<Item key={message.id}>
								<OwnerMessage text={message.text} pending />
							</Item>
						))}
						{cards?.map((card) => (
							<Item key={card.id}>
								<BrowserCardView card={card} />
							</Item>
						))}
						{approvals.map((approval) => (
							<Item key={approval.id}>
								<Approval approval={approval} />
							</Item>
						))}
						{setups.map((setup) => (
							<Item key={setup.id}>
								<VaultSetupCard setup={setup} />
							</Item>
						))}
					</MessageScrollerContent>
				</MessageScrollerViewport>
				{unread && (
					<MessageScrollerButton size="sm" className="w-auto rounded-full px-3 shadow-md">
						New messages
						<ArrowDownIcon />
					</MessageScrollerButton>
				)}
			</MessageScroller>
		</MessageScrollerProvider>
	);
}

function Item({ id, children }: { id?: string | undefined; children: ReactNode }) {
	return id === undefined ? (
		<MessageScrollerItem scrollAnchor={false}>{children}</MessageScrollerItem>
	) : (
		<MessageScrollerItem messageId={id} scrollAnchor={false}>
			{children}
		</MessageScrollerItem>
	);
}

function EdgeRow({ edge }: { edge: Edge }) {
	return edge === "start" ? (
		<Marker variant="separator" data-edge="start" className="px-1 pt-4">
			<MarkerContent>Start of conversation</MarkerContent>
		</Marker>
	) : (
		<div ref={watchSentinel} data-edge="earlier" className="flex justify-center pt-4">
			<Button variant="ghost" size="sm" onClick={() => void chat.loadEarlier().catch(() => undefined)}>
				Load earlier
			</Button>
		</div>
	);
}

function OwnerMessage({
	text,
	viaTelegram = false,
	pending = false,
}: {
	text: string;
	viaTelegram?: boolean;
	pending?: boolean;
}) {
	return (
		<Message align="end" className={pending ? "opacity-60" : undefined}>
			<MessageContent>
				<Bubble align="end" variant="muted">
					<BubbleContent className="whitespace-pre-wrap">{text}</BubbleContent>
				</Bubble>
				{viaTelegram && <MessageFooter>via Telegram</MessageFooter>}
			</MessageContent>
		</Message>
	);
}

const sameRow = (a: { row: Row }, b: { row: Row }) =>
	keyOf(a.row) === keyOf(b.row) &&
	(a.row.kind !== "gap" || (b.row.kind === "gap" && a.row.gap === b.row.gap));

const RowView = memo(function RowView({ row }: { row: Row }) {
	switch (row.kind) {
		case "gap":
			return (
				<div className="flex justify-center">
					<Button variant="ghost" size="sm" onClick={() => void chat.fillGap(row.gap).catch(() => undefined)}>
						Show missed messages
					</Button>
				</div>
			);
		case "note":
			return (
				<Marker className="justify-center">
					<MarkerContent>{row.text}</MarkerContent>
				</Marker>
			);
		case "message":
			return row.role === "user" ? (
				<OwnerMessage text={row.text} viaTelegram={row.viaTelegram} />
			) : (
				<Message>
					<MessageContent>
						<Markdown text={row.text} />
						{row.viaTelegram && <MessageFooter>via Telegram</MessageFooter>}
					</MessageContent>
				</Message>
			);
	}
}, sameRow);
