import type { TranscriptView } from "@earendil-works/pi-durable";
import { Alert, AlertDescription } from "@web/components/ui/alert";
import { Bubble, BubbleContent } from "@web/components/ui/bubble";
import { Button } from "@web/components/ui/button";
import { CodeBlockCopyButton } from "@web/components/ui/code-block";
import { Empty, EmptyDescription, EmptyHeader } from "@web/components/ui/empty";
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
import {
	Trace,
	TraceCollapsible,
	TraceCollapsibleContent,
	TraceCollapsibleTrigger,
	TraceIcon,
	TraceLine,
	TraceTitle,
} from "@web/components/ui/trace";
import { CircleAlertIcon, WrenchIcon } from "lucide-react";
import { memo, type ReactNode, useMemo } from "react";
import type { ApprovalCard, BrowserCard, VaultSetup } from "../../../shared/contracts";
import { BrowserCardView } from "../browser/card";
import { viewer } from "../browser/live-view";
import { useStore } from "../lib/store";
import { VaultSetupCard } from "../vault/setup-card";
import { Approval } from "./approval";
import { Markdown } from "./markdown";
import { type Edge, edgeOf, keyOf, liveOf, type Row, rowsOf } from "./rows";
import { chat, type Outgoing } from "./store";

const BAND_PX = 600;
const VIEWPORT = "[data-slot=message-scroller-viewport]";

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
	const shown = useStore(viewer);
	const browserFull = shown.kind !== "closed" && shown.full;
	const items = view?.items;
	const rows = useMemo(() => (items === undefined ? [] : rowsOf(items)), [items]);
	const { running, thinking, tools, streaming, failure } = liveOf(view?.docs["pi.live"]);
	const empty =
		view !== undefined &&
		rows.length === 0 &&
		edgeOf(view.items) === "start" &&
		waiting.length === 0 &&
		!running &&
		failure === undefined &&
		approvals.length === 0 &&
		setups.length === 0 &&
		(cards?.length ?? 0) === 0;

	return (
		<MessageScrollerProvider autoScroll>
			<MessageScroller className="min-h-0 flex-1">
				<MessageScrollerViewport
					preserveScrollOnPrepend
					data-browser-full={browserFull || undefined}
					className="data-browser-full:contain-none data-browser-full:mask-none"
				>
					{view !== undefined && !empty && <EdgeRow edge={edgeOf(view.items)} />}
					<MessageScrollerContent className="py-4">
						{empty && (
							<Item>
								<Empty>
									<EmptyHeader>
										<EmptyDescription>Say something to start.</EmptyDescription>
									</EmptyHeader>
								</Empty>
							</Item>
						)}
						{rows.map((row) => (
							<Item
								key={keyOf(row)}
								id={row.kind === "gap" ? undefined : String(row.id)}
								anchor={row.kind === "message" && row.role === "user"}
							>
								<RowView row={row} />
							</Item>
						))}
						{running && (thinking !== undefined || tools.length > 0 || streaming === undefined) && (
							<Item>
								<Activity thinking={thinking} tools={tools} />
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
							<Item key={message.id} anchor>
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
				<MessageScrollerButton className="rounded-full shadow-md" />
			</MessageScroller>
		</MessageScrollerProvider>
	);
}

function Item({
	id,
	anchor = false,
	children,
}: {
	id?: string | undefined;
	anchor?: boolean;
	children: ReactNode;
}) {
	return id === undefined ? (
		<MessageScrollerItem scrollAnchor={anchor}>{children}</MessageScrollerItem>
	) : (
		<MessageScrollerItem messageId={id} scrollAnchor={anchor}>
			{children}
		</MessageScrollerItem>
	);
}

function Activity({ thinking, tools }: { thinking: string | undefined; tools: string[] }) {
	const thought = (
		<TraceLine status="running">
			<TraceTitle>Thinking</TraceTitle>
		</TraceLine>
	);
	return (
		<Trace>
			{thinking ? (
				<TraceCollapsible>
					<TraceCollapsibleTrigger>{thought}</TraceCollapsibleTrigger>
					<TraceCollapsibleContent className="whitespace-pre-wrap">{thinking}</TraceCollapsibleContent>
				</TraceCollapsible>
			) : (
				tools.length === 0 && thought
			)}
			{tools.map((tool, index) => (
				<TraceLine key={`${index}:${tool}`} status="running">
					<TraceIcon>
						<WrenchIcon />
					</TraceIcon>
					<TraceTitle>Using {tool}</TraceTitle>
				</TraceLine>
			))}
		</Trace>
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

const sameRow = ({ row: a }: { row: Row }, { row: b }: { row: Row }) => {
	if (a.kind === "gap") return b.kind === "gap" && a.gap === b.gap;
	if (a.kind === "note") return b.kind === "note" && a.id === b.id && a.text === b.text;
	return (
		b.kind === "message" &&
		a.id === b.id &&
		a.role === b.role &&
		a.text === b.text &&
		a.viaTelegram === b.viaTelegram
	);
};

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
					<MessageContent className="gap-2">
						<Markdown text={row.text} />
						<MessageFooter className="gap-2 px-0">
							<CodeBlockCopyButton value={row.text} data-slot="message-copy-button" size="icon-sm" />
							{row.viaTelegram && <span>via Telegram</span>}
						</MessageFooter>
					</MessageContent>
				</Message>
			);
	}
}, sameRow);
