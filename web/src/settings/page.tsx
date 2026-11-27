import { useState } from "react";
import type { GoogleLink } from "../../../src/integrations/google-types";
import { sendJson } from "../lib/http";
import { useQuery } from "../lib/store";
import { TelegramCard } from "./telegram";

const LINK_ERRORS: Record<string, string> = {
	SESSION_NOT_FRESH: "Sign out and in again, then unlink. Unlinking needs a sign-in from the last day.",
	access_denied: "Google linking was cancelled.",
};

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
		<div className="page">
			{error && <p className="error">{error}</p>}
			<section>
				<h2>Google</h2>
				{link?.status === "unlinked" && (
					<div className="card">
						<p className="muted">Not linked. The agent cannot read Gmail, Calendar or Contacts.</p>
						<div className="actions">
							<button type="button" onClick={connect}>
								Link Google
							</button>
						</div>
					</div>
				)}
				{link?.status === "linked" && (
					<div className="card">
						<p>Google linked{link.email === "" ? "" : ` as ${link.email}`}</p>
						{link.missingScopes.length > 0 && (
							<p className="muted">
								Missing permissions: {link.missingScopes.map((scope) => scope.split("/").at(-1)).join(", ")}.
								Link again to grant them.
							</p>
						)}
						<div className="actions">
							{link.missingScopes.length > 0 && (
								<button type="button" onClick={connect}>
									Link Google
								</button>
							)}
							<button type="button" className="quiet" onClick={() => unlink(link.accountId)}>
								Unlink
							</button>
						</div>
					</div>
				)}
			</section>
			<section>
				<TelegramCard />
			</section>
		</div>
	);
}
