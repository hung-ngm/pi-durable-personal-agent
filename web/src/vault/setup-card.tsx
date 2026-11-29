import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@web/components/ui/card";
import { useState } from "react";
import type { VaultSetup } from "../../../shared/contracts";
import { sendJson } from "../lib/http";
import { ErrorAlert } from "../shell/page";
import { KIND_LABEL, VaultForm } from "./form";

export const dismissSetup = (id: string) =>
	sendJson("POST", `/api/vault/setups/${encodeURIComponent(id)}/dismiss`);

export function VaultSetupCard({
	setup,
	onSaved = () => undefined,
	onDismissed = () => undefined,
}: {
	setup: VaultSetup;
	onSaved?: () => void;
	onDismissed?: () => void;
}) {
	const [error, setError] = useState<string>();
	const dismiss = async () => {
		setError(undefined);
		const reply = await dismissSetup(setup.id);
		if (reply.ok) onDismissed();
		else setError(reply.error ?? `Could not dismiss the request (${reply.status}).`);
	};
	return (
		<section aria-label="Vault setup request">
			<Card size="sm">
				<CardHeader>
					<CardTitle>The agent asks for a {KIND_LABEL[setup.kind].toLowerCase()}</CardTitle>
					<CardDescription>{setup.label}</CardDescription>
				</CardHeader>
				<CardContent className="flex flex-col gap-3">
					{error !== undefined && <ErrorAlert>{error}</ErrorAlert>}
					<VaultForm setup={setup} onSaved={onSaved} onDismiss={() => void dismiss()} />
				</CardContent>
			</Card>
		</section>
	);
}
