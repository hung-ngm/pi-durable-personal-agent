import { Alert, AlertDescription } from "@web/components/ui/alert";
import { Badge } from "@web/components/ui/badge";
import { Button } from "@web/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@web/components/ui/dialog";
import {
	Item,
	ItemActions,
	ItemContent,
	ItemDescription,
	ItemGroup,
	ItemTitle,
} from "@web/components/ui/item";
import { PlusIcon } from "lucide-react";
import { useState } from "react";
import { handleOf, type VaultItem, type VaultSetup } from "../../../shared/contracts";
import { sendJson } from "../lib/http";
import { useQuery } from "../lib/store";
import { EmptyList, Page, PageSection } from "../shell/page";
import { KIND_LABEL, VaultForm } from "./form";
import { dismissSetup, VaultSetupCard } from "./setup-card";

function SetupRequest({ setupId, onSaved }: { setupId: string; onSaved: () => Promise<void> }) {
	const [setup, request] = useQuery<VaultSetup | null>(`/api/vault/setups/${encodeURIComponent(setupId)}`, {
		fallback: null,
	});
	if (setup === undefined) return null;
	if (setup === null)
		return (
			<Alert>
				<AlertDescription>This request is already closed.</AlertDescription>
			</Alert>
		);
	return (
		<VaultSetupCard
			setup={setup}
			onSaved={() => void onSaved()}
			onDismiss={() => void dismissSetup(setup.id).then(request.refresh)}
		/>
	);
}

export function VaultList({ items, onDelete }: { items: VaultItem[]; onDelete: (name: string) => void }) {
	if (items.length === 0) return <EmptyList>None yet.</EmptyList>;
	return (
		<ItemGroup>
			{items.map((item) => (
				<Item key={item.id} variant="outline" role="listitem">
					<ItemContent className="min-w-0">
						<ItemTitle className="line-clamp-none flex-wrap [overflow-wrap:anywhere]">
							<span className="font-mono">{handleOf(item.name)}</span>
							<Badge variant="secondary">{KIND_LABEL[item.kind]}</Badge>
						</ItemTitle>
						<ItemDescription className="line-clamp-none [overflow-wrap:anywhere]">
							{item.label}
							{item.hint !== "" && ` · ${item.hint}`}
						</ItemDescription>
						<ItemDescription className="line-clamp-none [overflow-wrap:anywhere]">
							{item.origins.length === 0 ? "No origins" : item.origins.join(", ")}
						</ItemDescription>
					</ItemContent>
					<ItemActions>
						<Button size="sm" variant="ghost" onClick={() => onDelete(item.name)}>
							Delete
						</Button>
					</ItemActions>
				</Item>
			))}
		</ItemGroup>
	);
}

function AddSecret({ onSaved }: { onSaved: () => Promise<void> }) {
	const [opened, setOpened] = useState(0);
	return (
		<Dialog onOpenChange={(open) => open && setOpened(opened + 1)}>
			<DialogTrigger render={<Button variant="outline" className="self-start" />}>
				<PlusIcon data-icon="inline-start" />
				Add a secret
			</DialogTrigger>
			<DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
				<DialogHeader>
					<DialogTitle>Add a secret</DialogTitle>
					<DialogDescription>The agent sees only its handle, never the value.</DialogDescription>
				</DialogHeader>
				<VaultForm key={opened} onSaved={() => void onSaved()} />
			</DialogContent>
		</Dialog>
	);
}

export function VaultPage({ setupId }: { setupId: string | null }) {
	const [items, vault] = useQuery<VaultItem[]>("/api/vault/items");
	const [error, setError] = useState<string>();

	const remove = async (name: string) => {
		const reply = await sendJson("DELETE", `/api/vault/items/${encodeURIComponent(name)}`);
		setError(reply.ok ? undefined : `Delete failed (${reply.status}).`);
		await vault.refresh();
	};

	return (
		<Page error={error}>
			{setupId !== null && (
				<PageSection title="Requested by the agent">
					<SetupRequest setupId={setupId} onSaved={vault.refresh} />
				</PageSection>
			)}
			<PageSection title="Secrets">
				{items !== undefined && <VaultList items={items} onDelete={(name) => void remove(name)} />}
				<AddSecret onSaved={vault.refresh} />
			</PageSection>
		</Page>
	);
}
