import { useCallback, useEffect, useState } from "react";
import type { GoogleLink } from "../../src/integrations/google-types";

const LINK_ERRORS: Record<string, string> = {
	SESSION_NOT_FRESH: "Sign out and in again, then unlink. Unlinking needs a sign-in from the last day.",
	access_denied: "Google linking was cancelled.",
};

export function SettingsPage() {
	const [link, setLink] = useState<GoogleLink>();
	const [error, setError] = useState<string | undefined>(() => {
		const code = new URLSearchParams(location.search).get("error");
		return code === null ? undefined : (LINK_ERRORS[code] ?? `Google linking failed: ${code}.`);
	});

	const load = useCallback(async () => {
		const response = await fetch("/api/google");
		if (response.ok) setLink(await response.json());
	}, []);
	useEffect(() => {
		void load();
	}, [load]);

	const connect = async () => {
		const response = await fetch("/api/auth/link-social", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ provider: "google", callbackURL: "/settings", errorCallbackURL: "/settings" }),
		});
		const body: { url?: string } = await response.json().catch(() => ({}));
		if (response.ok && body.url !== undefined) location.assign(body.url);
		else setError(`Could not start Google linking (${response.status}).`);
	};

	const unlink = async (accountId: string) => {
		const response = await fetch("/api/auth/unlink-account", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ accountId }),
		});
		const body: { code?: string } = await response.json().catch(() => ({}));
		setError(
			response.ok ? undefined : (LINK_ERRORS[body.code ?? ""] ?? `Unlink failed (${response.status}).`),
		);
		await load();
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
		</div>
	);
}
