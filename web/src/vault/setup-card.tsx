import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@web/components/ui/card";
import type { VaultSetup } from "../../../src/agent/vault/types";
import { sendJson } from "../lib/http";
import { KIND_LABEL, VaultForm } from "./form";

export async function dismissSetup(id: string): Promise<void> {
	await sendJson("POST", `/api/vault/setups/${encodeURIComponent(id)}/dismiss`);
}

export function VaultSetupCard({
	setup,
	onSaved = () => undefined,
	onDismiss = () => void dismissSetup(setup.id),
}: {
	setup: VaultSetup;
	onSaved?: () => void;
	onDismiss?: () => void;
}) {
	return (
		<section aria-label="Vault setup request">
			<Card size="sm">
				<CardHeader>
					<CardTitle>The agent asks for a {KIND_LABEL[setup.kind].toLowerCase()}</CardTitle>
					<CardDescription>{setup.label}</CardDescription>
				</CardHeader>
				<CardContent>
					<VaultForm setup={setup} onSaved={onSaved} onDismiss={onDismiss} />
				</CardContent>
			</Card>
		</section>
	);
}
