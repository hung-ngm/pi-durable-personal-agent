import { Button } from "@web/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@web/components/ui/card";
import { useState } from "react";
import type { GoogleLink } from "../../../src/integrations/google-types";
import { sendJson } from "../lib/http";
import { useQuery } from "../lib/store";
import { Page } from "../shell/page";
import { TelegramCard } from "./telegram";

const LINK_ERRORS: Record<string, string> = {
	SESSION_NOT_FRESH: "Sign out and in again, then unlink. Unlinking needs a sign-in from the last day.",
	access_denied: "Google linking was cancelled.",
};

const scopeName = (scope: string) => scope.split("/").at(-1);

export function GoogleCard({
	link,
	onLink,
	onUnlink,
}: {
	link: GoogleLink | undefined;
	onLink: () => void;
	onUnlink: (accountId: string) => void;
}) {
	const linked = link?.status === "linked" ? link : undefined;
	const missing = linked?.missingScopes ?? [];
	return (
		<Card>
			<CardHeader>
				<CardTitle>
					<h2>Google</h2>
				</CardTitle>
				<CardDescription>
					{link === undefined && "Checking the link."}
					{link?.status === "unlinked" && "Not linked. The agent cannot read Gmail, Calendar or Contacts."}
					{linked !== undefined && `Google linked${linked.email === "" ? "" : ` as ${linked.email}`}`}
				</CardDescription>
			</CardHeader>
			{missing.length > 0 && (
				<CardContent className="text-sm text-muted-foreground">
					Missing permissions: {missing.map(scopeName).join(", ")}. Link again to grant them.
				</CardContent>
			)}
			{link !== undefined && (
				<CardContent className="flex flex-wrap gap-2">
					{(linked === undefined || missing.length > 0) && <Button onClick={onLink}>Link Google</Button>}
					{linked !== undefined && (
						<Button variant="outline" onClick={() => onUnlink(linked.accountId)}>
							Unlink
						</Button>
					)}
				</CardContent>
			)}
		</Card>
	);
}

export function SettingsPage() {
	const [link, google] = useQuery<GoogleLink>("/api/google");
	const [error, setError] = useState<string | undefined>(() => {
		const code = new URLSearchParams(location.search).get("error");
		return code === null ? undefined : (LINK_ERRORS[code] ?? `Google linking failed: ${code}.`);
	});

	const connect = async () => {
		const reply = await sendJson<{ url?: string }>("POST", "/api/auth/link-social", {
			provider: "google",
			callbackURL: "/settings",
			errorCallbackURL: "/settings",
		});
		const url = reply.ok ? reply.body?.url : undefined;
		if (url !== undefined) location.assign(url);
		else setError(`Could not start Google linking (${reply.status}).`);
	};

	const unlink = async (accountId: string) => {
		const reply = await sendJson("POST", "/api/auth/unlink-account", { accountId });
		setError(reply.ok ? undefined : (LINK_ERRORS[reply.code ?? ""] ?? `Unlink failed (${reply.status}).`));
		await google.refresh();
	};

	return (
		<Page error={error}>
			<GoogleCard link={link} onLink={() => void connect()} onUnlink={(id) => void unlink(id)} />
			<TelegramCard />
		</Page>
	);
}
