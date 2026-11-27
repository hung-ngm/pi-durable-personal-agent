import { type FormEvent, type KeyboardEvent, useState } from "react";
import { chat } from "./chat/store";
import { ChatLog } from "./chat/thread";
import { clock, query, store, useStore } from "./lib/store";
import { MemoryPage } from "./memory/page";
import { SettingsPage } from "./settings/page";
import { VaultPage } from "./vault/page";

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
			<ChatLog
				hidden={page !== "chat"}
				view={view}
				waiting={waiting}
				cards={cards}
				approvals={approvals}
				setups={setups}
			/>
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
