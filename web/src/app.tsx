import { applyImmutable } from "@earendil-works/chord/delta";
import type { ConversationView, EntryRecord, LiveState } from "@earendil-works/pi-durable";
import {
	type FormEvent,
	type KeyboardEvent,
	type RefObject,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import type { MessageEntryData } from "../../src/agent/intake";
import type { VaultSetup } from "../../src/agent/vault/types";
import type { ApprovalCard, ClientFrame, ServerFrame } from "../../src/channels/web-socket";
import { BrowserPage } from "./browser";
import { MemoryPage } from "./memory";
import { SettingsPage } from "./settings";
import { handleOf, VaultPage, VaultSetupCard } from "./vault";

type Status = "connecting" | "open" | "offline";
type Outgoing = { id: string; text: string };
type Me = { email: string; telegramLinked: boolean };

export function App() {
	const [me, setMe] = useState<Me | null>();
	const refresh = useCallback(async () => {
		const response = await fetch("/api/me");
		setMe(response.ok ? ((await response.json()) as Me) : null);
	}, []);
	useEffect(() => {
		void refresh();
	}, [refresh]);
	if (me === undefined) return null;
	if (me === null) return <SignIn onSignedIn={refresh} />;
	return <Chat me={me} refresh={refresh} />;
}

async function postJson(path: string, body: unknown): Promise<Response> {
	return fetch(path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

function SignIn({ onSignedIn }: { onSignedIn: () => void }) {
	const [email, setEmail] = useState("");
	const [otp, setOtp] = useState("");
	const [step, setStep] = useState<"email" | "code">("email");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		setBusy(true);
		setError(undefined);
		if (step === "email") {
			const response = await postJson("/api/auth/email-otp/send-verification-otp", {
				email,
				type: "sign-in",
			});
			if (response.ok) setStep("code");
			else setError("That address did not work. Check it and try again.");
		} else {
			const response = await postJson("/api/auth/sign-in/email-otp", { email, otp });
			if (response.ok) onSignedIn();
			else setError("That code is wrong or expired.");
		}
		setBusy(false);
	};

	return (
		<div className="app">
			<form className="gate" onSubmit={submit}>
				{step === "email" ? (
					<>
						<p>Sign in with your email. We send you a code.</p>
						<input
							type="email"
							autoComplete="email"
							value={email}
							onChange={(event) => setEmail(event.target.value)}
						/>
					</>
				) : (
					<>
						<p>If {email} is the owner's address, a 6-digit code is on its way.</p>
						<input
							inputMode="numeric"
							autoComplete="one-time-code"
							maxLength={6}
							value={otp}
							onChange={(event) => setOtp(event.target.value.replace(/\D/g, ""))}
						/>
					</>
				)}
				{error && <p className="error">{error}</p>}
				<button type="submit" disabled={busy || (step === "email" ? email === "" : otp.length !== 6)}>
					{step === "email" ? "Send code" : "Sign in"}
				</button>
				{step === "code" && (
					<button type="button" className="quiet" onClick={() => setStep("email")}>
						Use another address
					</button>
				)}
			</form>
		</div>
	);
}

type LinkCode = { code: string; url: string; username: string; expiresAt: number };

function TelegramLink({ linked, refresh }: { linked: boolean; refresh: () => Promise<void> }) {
	const [link, setLink] = useState<LinkCode>();
	useEffect(() => {
		if (link === undefined || linked) return;
		const timer = setInterval(() => {
			if (Date.now() > link.expiresAt) setLink(undefined);
			else void refresh();
		}, 3000);
		return () => clearInterval(timer);
	}, [link, linked, refresh]);

	if (linked) return <span className="status">Telegram linked</span>;
	if (link === undefined) {
		const start = async () => {
			const response = await fetch("/api/telegram/link-code", { method: "POST" });
			if (response.ok) setLink((await response.json()) as LinkCode);
		};
		return (
			<button type="button" className="quiet" onClick={start}>
				Link Telegram
			</button>
		);
	}
	return (
		<span className="status">
			<a href={link.url} target="_blank" rel="noreferrer">
				Open @{link.username}
			</a>
			or send <code>/start {link.code}</code>
		</span>
	);
}

function Chat({ me, refresh }: { me: Me; refresh: () => Promise<void> }) {
	const [status, setStatus] = useState<Status>("connecting");
	const [view, setView] = useState<ConversationView>();
	const [approvals, setApprovals] = useState<ApprovalCard[]>([]);
	const [setups, setSetups] = useState<VaultSetup[]>([]);
	const [outbox, setOutbox] = useState<Outgoing[]>([]);
	const [draft, setDraft] = useState("");
	const setupId = new URLSearchParams(location.search).get("setup");
	const [page, setPage] = useState<"chat" | "memory" | "vault" | "browser" | "settings">(
		setupId !== null
			? "vault"
			: location.pathname === "/settings"
				? "settings"
				: location.pathname === "/browser"
					? "browser"
					: "chat",
	);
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
				for (const message of outboxRef.current) ws.send(frame(message));
			};
			ws.onmessage = (event) => {
				const message = JSON.parse(event.data as string) as ServerFrame;
				if (message.type === "approvals") setApprovals(message.approvals);
				else if (message.type === "setups") setSetups(message.setups);
				else if (message.type === "view") setView(message.view);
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
	}, []);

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
	const decide = (approvalId: string, allow: boolean) => {
		const decision: ClientFrame = { type: "decide", approvalId, allow };
		socket.current?.send(JSON.stringify(decision));
	};
	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) send();
		if (event.key === "Enter" && !event.shiftKey) event.preventDefault();
	};

	return (
		<div className="app">
			<header>
				<h1>Agent</h1>
				<nav>
					<button
						type="button"
						className={page === "chat" ? "tab active" : "tab"}
						onClick={() => setPage("chat")}
					>
						Chat
					</button>
					<button
						type="button"
						className={page === "memory" ? "tab active" : "tab"}
						onClick={() => setPage("memory")}
					>
						Memory
					</button>
					<button
						type="button"
						className={page === "vault" ? "tab active" : "tab"}
						onClick={() => setPage("vault")}
					>
						Vault
					</button>
					<button
						type="button"
						className={page === "browser" ? "tab active" : "tab"}
						onClick={() => setPage("browser")}
					>
						Browser
					</button>
					<button
						type="button"
						className={page === "settings" ? "tab active" : "tab"}
						onClick={() => setPage("settings")}
					>
						Settings
					</button>
				</nav>
				<TelegramLink linked={me.telegramLinked} refresh={refresh} />
				<span className="status">
					<span className={`dot ${status === "open" ? "open" : ""}`} />
					{status === "open" ? "Connected" : status === "connecting" ? "Connecting" : "Offline, retrying"}
				</span>
			</header>
			{page === "memory" && <MemoryPage />}
			{page === "vault" && <VaultPage setupId={setupId} />}
			{page === "browser" && <BrowserPage />}
			{page === "settings" && <SettingsPage />}
			<div className="log" ref={logRef} hidden={page !== "chat"}>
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
				{approvals.map((approval) => (
					<Approval key={approval.id} approval={approval} decide={decide} />
				))}
				{setups.map((setup) => (
					<VaultSetupCard key={setup.id} setup={setup} />
				))}
			</div>
			<form onSubmit={send} hidden={page !== "chat"}>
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

function Approval({
	approval,
	decide,
}: {
	approval: ApprovalCard;
	decide: (approvalId: string, allow: boolean) => void;
}) {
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
				<button type="button" onClick={() => decide(approval.id, true)}>
					Approve
				</button>
				<button type="button" className="quiet" onClick={() => decide(approval.id, false)}>
					Deny
				</button>
			</div>
		</section>
	);
}

const VAULT_LINES: Record<string, string> = {
	"app.vault_saved": "Saved as",
	"app.vault_dismissed": "Dismissed the request for",
};

function vaultName(data: EntryRecord["data"]): string {
	return typeof data === "object" && data !== null && !Array.isArray(data) && typeof data.name === "string"
		? data.name
		: "";
}

function Entry({ entry }: { entry: EntryRecord }) {
	const vaultLine = VAULT_LINES[entry.kind];
	if (vaultLine !== undefined)
		return (
			<p className="msg note">
				{vaultLine} {handleOf(vaultName(entry.data))}
			</p>
		);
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
	const viaTelegram = (entry.data as MessageEntryData | undefined)?.channel === "telegram";
	return (
		<p className={`msg ${messages[0].role}`}>
			{text}
			{viaTelegram && <span className="via">via Telegram</span>}
		</p>
	);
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
