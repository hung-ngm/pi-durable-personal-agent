import type { EntryRecord, LiveState } from "@earendil-works/pi-durable";
import { type FormEvent, type KeyboardEvent, type ReactNode, useState } from "react";
import type { MessageEntryData } from "../../src/agent/intake";
import type { ApprovalCard } from "../../src/channels/web-socket";
import { BrowserCardView } from "./browser-card";
import { chat, followLog } from "./chat-store";
import { MemoryPage } from "./memory";
import { SettingsPage } from "./settings";
import { clock, query, store, useStore } from "./store";
import { handleOf, VaultPage, VaultSetupCard } from "./vault";

type Me = { email: string; telegramLinked: boolean };

const me = query<Me | null>("/api/me", { fallback: null });
const meWhileLinking = store(undefined, () => {
	const timer = setInterval(() => void me.refresh(), 3000);
	return () => clearInterval(timer);
});

export function App() {
	const current = useStore(me);
	if (current === undefined) return null;
	if (current === null) return <SignIn onSignedIn={me.refresh} />;
	return <Chat me={current} />;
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

function TelegramLink({ linked }: { linked: boolean }) {
	const [link, setLink] = useState<LinkCode>();
	if (linked) return <span className="status">Telegram linked</span>;
	const start = async () => {
		const response = await fetch("/api/telegram/link-code", { method: "POST" });
		if (response.ok) setLink((await response.json()) as LinkCode);
	};
	return link === undefined ? <LinkButton start={start} /> : <PendingLink link={link} start={start} />;
}

function LinkButton({ start }: { start: () => Promise<void> }) {
	return (
		<button type="button" className="quiet" onClick={start}>
			Link Telegram
		</button>
	);
}

function PendingLink({ link, start }: { link: LinkCode; start: () => Promise<void> }) {
	const expired = useStore(clock) > link.expiresAt;
	return expired ? <LinkButton start={start} /> : <LinkCodeShown link={link} />;
}

function LinkCodeShown({ link }: { link: LinkCode }) {
	useStore(meWhileLinking);
	return (
		<span className="status">
			<a href={link.url} target="_blank" rel="noreferrer">
				Open @{link.username}
			</a>
			or send <code>/start {link.code}</code>
		</span>
	);
}

function Chat({ me }: { me: Me }) {
	const { status, view, approvals, setups, outbox: waiting, cards } = useStore(chat);
	const [draft, setDraft] = useState("");
	const setupId = new URLSearchParams(location.search).get("setup");
	const [page, setPage] = useState<"chat" | "memory" | "vault" | "settings">(
		setupId !== null ? "vault" : location.pathname === "/settings" ? "settings" : "chat",
	);
	const entries = view?.entries ?? [];

	const live = view?.docs["pi.live"] as LiveState | undefined;
	const streaming = live?.generation?.message?.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("");

	const send = (event?: FormEvent) => {
		event?.preventDefault();
		const text = draft.trim();
		if (text === "") return;
		chat.sendText(text);
		setDraft("");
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
						className={page === "settings" ? "tab active" : "tab"}
						onClick={() => setPage("settings")}
					>
						Settings
					</button>
				</nav>
				<TelegramLink linked={me.telegramLinked} />
				<span className="status">
					<span className={`dot ${status === "open" ? "open" : ""}`} />
					{status === "open" ? "Connected" : status === "connecting" ? "Connecting" : "Offline, retrying"}
				</span>
			</header>
			{page === "memory" && <MemoryPage />}
			{page === "vault" && <VaultPage setupId={setupId} />}
			{page === "settings" && <SettingsPage />}
			<div className="log" ref={followLog} hidden={page !== "chat"}>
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
				{cards?.map((card) => (
					<BrowserCardView key={card.id} card={card} />
				))}
				{approvals.map((approval) => (
					<Approval key={approval.id} approval={approval} decide={chat.decide} />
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

const IMAGE_REFERENCE = /!\[([^\]\n]*)\]\(\/artifacts\/([A-Za-z0-9]+)\)/g;

function MessageText({ text }: { text: string }) {
	const parts: ReactNode[] = [];
	let at = 0;
	for (const match of text.matchAll(IMAGE_REFERENCE)) {
		parts.push(text.slice(at, match.index));
		parts.push(
			<a
				key={match.index}
				className="msg-image"
				href={`/artifacts/${match[2]}`}
				target="_blank"
				rel="noreferrer"
			>
				<img src={`/artifacts/${match[2]}`} alt={match[1]} loading="lazy" />
			</a>,
		);
		at = match.index + match[0].length;
	}
	parts.push(text.slice(at));
	return <>{parts}</>;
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
			<MessageText text={text} />
			{viaTelegram && <span className="via">via Telegram</span>}
		</p>
	);
}
