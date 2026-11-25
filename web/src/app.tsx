import { applyImmutable } from "@earendil-works/chord/delta";
import type { ConversationView, EntryRecord, LiveState } from "@earendil-works/pi-durable";
import { type FormEvent, type KeyboardEvent, type RefObject, useEffect, useRef, useState } from "react";
import type { MessageEntryData } from "../../src/agent/intake";
import type { ClientFrame, ServerFrame } from "../../src/channels/web-socket";

type Status = "checking" | "locked" | "connecting" | "open" | "offline";
type Outgoing = { id: string; text: string };

export function App() {
	const [status, setStatus] = useState<Status>("checking");
	useEffect(() => {
		// A plain GET reaches the Worker's owner check: 401 means no session, anything else means the cookie is good.
		void fetch("/api/chat").then((response) => setStatus(response.status === 401 ? "locked" : "connecting"));
	}, []);
	if (status === "checking") return null;
	if (status === "locked") return <Gate onUnlocked={() => setStatus("connecting")} />;
	return <Chat status={status} setStatus={setStatus} />;
}

function Gate({ onUnlocked }: { onUnlocked: () => void }) {
	const [token, setToken] = useState("");
	const [error, setError] = useState(false);
	const submit = async (event: FormEvent) => {
		event.preventDefault();
		const response = await fetch("/api/dev-session", { method: "POST", body: JSON.stringify({ token }) });
		if (response.ok) onUnlocked();
		else setError(true);
	};
	return (
		<div className="app">
			<form className="gate" onSubmit={submit}>
				<p>Enter the owner token. Sign-in by email arrives in the next step.</p>
				<input type="password" value={token} onChange={(event) => setToken(event.target.value)} />
				{error && <p className="error">That token is wrong.</p>}
				<button type="submit" disabled={token === ""} style={{ padding: "10px 18px" }}>
					Unlock
				</button>
			</form>
		</div>
	);
}

function Chat({ status, setStatus }: { status: Status; setStatus: (status: Status) => void }) {
	const [view, setView] = useState<ConversationView>();
	const [outbox, setOutbox] = useState<Outgoing[]>([]);
	const [draft, setDraft] = useState("");
	const socket = useRef<WebSocket>(undefined);
	const outboxRef = useRef(outbox);
	outboxRef.current = outbox;
	const logRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		let retry = 0;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let stopped = false;
		const connect = () => {
			setStatus("connecting");
			const ws = new WebSocket(
				`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/chat`,
			);
			socket.current = ws;
			ws.onopen = () => {
				retry = 0;
				setStatus("open");
				// Resend what the server has not placed yet. The id is the Pi requestId, so a repeat is a no-op.
				for (const message of outboxRef.current) ws.send(frame(message));
			};
			ws.onmessage = (event) => {
				const message = JSON.parse(event.data as string) as ServerFrame;
				if (message.type === "view") setView(message.view);
				else setView((current) => applyImmutable(current, message.ops));
				scrollToEnd(logRef);
			};
			ws.onclose = () => {
				if (stopped) return;
				setStatus("offline");
				timer = setTimeout(connect, Math.min(10_000, 500 * 2 ** retry++));
			};
		};
		connect();
		return () => {
			stopped = true;
			clearTimeout(timer);
			socket.current?.close();
		};
	}, [setStatus]);

	const entries = view?.entries ?? [];
	const placed = new Set(entries.map(inboundOf).filter((id) => id !== undefined));
	const waiting = outbox.filter((message) => !placed.has(`web:${message.id}`));
	useEffect(() => {
		if (waiting.length !== outbox.length) setOutbox(waiting);
	}, [waiting, outbox]);

	const live = view?.docs["pi.live"] as LiveState | undefined;
	const streaming = live?.generation?.message?.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("");

	const send = (event?: FormEvent) => {
		event?.preventDefault();
		const text = draft.trim();
		if (text === "") return;
		const message = { id: crypto.randomUUID(), text };
		setOutbox((current) => [...current, message]);
		setDraft("");
		scrollToEnd(logRef);
		if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(frame(message));
	};
	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) send();
		if (event.key === "Enter" && !event.shiftKey) event.preventDefault();
	};

	return (
		<div className="app">
			<header>
				<h1>Agent</h1>
				<span className="status">
					<span className={`dot ${status === "open" ? "open" : ""}`} />
					{status === "open" ? "Connected" : status === "connecting" ? "Connecting" : "Offline, retrying"}
				</span>
			</header>
			<div className="log" ref={logRef}>
				{entries.length === 0 && waiting.length === 0 && <p className="empty">Say something to start.</p>}
				{entries.map((entry) => (
					<Entry key={entry.id} entry={entry} />
				))}
				{live?.run && streaming === undefined && <p className="thinking">Thinking</p>}
				{streaming && <p className="msg assistant">{streaming}</p>}
				{live?.runFailure && !live.run && (
					<p className="msg failure">
						No answer: {live.runFailure.reason}
						{live.runFailure.detail ? `. ${live.runFailure.detail}` : ""}
					</p>
				)}
				{waiting.map((message) => (
					<p key={message.id} className="msg user pending">
						{message.text}
					</p>
				))}
			</div>
			<form onSubmit={send}>
				<textarea
					rows={1}
					value={draft}
					placeholder="Message"
					onChange={(event) => setDraft(event.target.value)}
					onKeyDown={onKeyDown}
				/>
				<button type="submit" disabled={draft.trim() === ""}>
					Send
				</button>
			</form>
		</div>
	);
}

function Entry({ entry }: { entry: EntryRecord }) {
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
	if (text === "" || messages[0] === undefined) return null;
	return <p className={`msg ${messages[0].role}`}>{text}</p>;
}

function inboundOf(entry: EntryRecord): string | undefined {
	return (entry.data as MessageEntryData | undefined)?.inbound;
}

function scrollToEnd(log: RefObject<HTMLDivElement | null>): void {
	requestAnimationFrame(() => log.current?.scrollTo({ top: log.current.scrollHeight }));
}

function frame(message: Outgoing): string {
	return JSON.stringify({ type: "send", id: message.id, text: message.text } satisfies ClientFrame);
}
