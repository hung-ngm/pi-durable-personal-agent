import { Button } from "@web/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@web/components/ui/card";
import { sendJson } from "@web/lib/http";
import { me } from "@web/lib/me";
import { clock, store, useStore } from "@web/lib/store";
import { ErrorAlert } from "@web/shell/page";
import { useState } from "react";
import type { LinkCode } from "../../../shared/contracts";

export function TelegramCard() {
	const linked = useStore(me)?.telegramLinked === true;
	return (
		<Card>
			<CardHeader>
				<CardTitle>
					<h2>Telegram</h2>
				</CardTitle>
				<CardDescription>
					{linked
						? "Telegram linked"
						: "Not linked. Link it to chat with the agent and get reminders in Telegram."}
				</CardDescription>
			</CardHeader>
			{!linked && (
				<CardContent>
					<TelegramLink />
				</CardContent>
			)}
		</Card>
	);
}

function TelegramLink() {
	const [link, setLink] = useState<LinkCode>();
	const [error, setError] = useState<string>();
	const expired = useStore(clock) > (link?.expiresAt ?? 0);
	const start = async () => {
		const reply = await sendJson<LinkCode>("POST", "/api/telegram/link-codes");
		setError(reply.ok ? undefined : `Could not make a link code (${reply.status}).`);
		if (reply.ok && reply.body !== undefined) setLink(reply.body);
	};
	if (link === undefined || expired)
		return (
			<div className="flex flex-col items-start gap-3">
				<Button onClick={start}>Link Telegram</Button>
				{error !== undefined && <ErrorAlert>{error}</ErrorAlert>}
			</div>
		);
	return <LinkCodeShown link={link} />;
}

const pollWhileLinking = store(undefined, () => {
	const timer = setInterval(() => void me.refresh(), 3000);
	return () => clearInterval(timer);
});

function LinkCodeShown({ link }: { link: LinkCode }) {
	useStore(pollWhileLinking);
	return (
		<div className="flex flex-wrap items-center gap-2">
			<Button nativeButton={false} render={<a href={link.url} target="_blank" rel="noreferrer" />}>
				Open @{link.username}
			</Button>
			<span className="text-sm text-muted-foreground">
				or send <code>/start {link.code}</code>
			</span>
		</div>
	);
}
