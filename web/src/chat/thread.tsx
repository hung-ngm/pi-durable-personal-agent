import type { TranscriptView } from "@earendil-works/pi-durable";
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
	TraceDescription,
	TraceIcon,
	TraceLine,
	TraceTitle,
} from "@web/components/ui/trace";
import { HourglassIcon, RotateCwIcon, ScrollTextIcon, WrenchIcon } from "lucide-react";
import { memo, type ReactNode, useMemo } from "react";
import type { ApprovalCard, BrowserCard, VaultSetup } from "../../../shared/contracts";
import { BrowserCardView } from "../browser/card";
import { ErrorAlert } from "../shell/page";
import { VaultSetupCard } from "../vault/setup-card";
import { Approval } from "./approval";
import { Markdown } from "./markdown";
import { type Edge, edgeOf, type LiveTool, liveOf, type Retry, type Row, rowsOf, turnsOf } from "./rows";
import { chat, type Outgoing } from "./store";

const BAND_PX = 600;
const doneInBrowser = () => chat.sendText("I'm done in the browser.");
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
	const items = view?.items;
	const rows = useMemo(() => (items === undefined ? [] : rowsOf(items)), [items]);
	const { running, thinking, tools, streaming, retry, failure } = liveOf(view?.docs["pi.live"]);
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
					className="has-data-browser-full:contain-none has-data-browser-full:mask-none"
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
						{turnsOf(rows, waiting).map((turn) =>
							turn.kind === "row" ? (
								<Item key={turn.key} id={turn.row.kind === "gap" ? undefined : String(turn.row.id)}>
									<RowView row={turn.row} />
								</Item>
							) : (
								<Item key={turn.key} anchor>
									<OwnerMessage text={turn.message.text} pending />
								</Item>
							),
						)}
						{running &&
							(thinking !== undefined ||
								tools.length > 0 ||
								retry !== undefined ||
								streaming === undefined) && (
								<Item>
									<Activity thinking={thinking} tools={tools} retry={retry} />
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
								<ErrorAlert>{failure}</ErrorAlert>
							</Item>
						)}
						{cards?.map((card) => (
							<Item key={card.id}>
								<BrowserCardView card={card} onDone={doneInBrowser} />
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

function Activity({
	thinking,
	tools,
	retry,
}: {
	thinking: string | undefined;
	tools: LiveTool[];
	retry: Retry | undefined;
}) {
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
				tools.length === 0 && retry === undefined && thought
			)}
			{tools.map((tool, index) => (
				<TraceLine key={`${index}:${tool.callId}`} status={tool.parked ? "pending" : "running"}>
					<TraceIcon>{tool.parked ? <HourglassIcon /> : <WrenchIcon />}</TraceIcon>
					<TraceTitle>
						{tool.parked ? "Waiting on" : "Using"} {tool.name}
					</TraceTitle>
				</TraceLine>
			))}
			{retry !== undefined && (
				<TraceLine status="pending">
					<TraceIcon>
						<RotateCwIcon />
					</TraceIcon>
					<TraceTitle>Retrying</TraceTitle>
					<TraceDescription>{retry.error}</TraceDescription>
				</TraceLine>
			)}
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
	if (a.kind === "note" || a.kind === "summary")
		return b.kind === a.kind && a.id === b.id && a.text === b.text;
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
		case "summary":
			return (
				<Trace>
					<TraceCollapsible>
						<TraceCollapsibleTrigger>
							<TraceLine>
								<TraceIcon>
									<ScrollTextIcon />
								</TraceIcon>
								<TraceTitle>Earlier messages summarized</TraceTitle>
							</TraceLine>
						</TraceCollapsibleTrigger>
						<TraceCollapsibleContent className="whitespace-pre-wrap">{row.text}</TraceCollapsibleContent>
					</TraceCollapsible>
				</Trace>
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
