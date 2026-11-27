import { useState } from "react";
import type { VaultItem, VaultSetup } from "../../../src/agent/vault/types";
import { sendJson } from "../lib/http";
import { useQuery } from "../lib/store";
import { handleOf, KIND_LABEL, VaultForm } from "./form";
import { dismissSetup, VaultSetupCard } from "./setup-card";

function SetupRequest({ setupId, onSaved }: { setupId: string; onSaved: () => Promise<void> }) {
	const [setup, request] = useQuery<VaultSetup | null>(`/api/vault/setups/${encodeURIComponent(setupId)}`, {
		fallback: null,
	});
	if (setup === undefined) return null;
	if (setup === null) return <p className="empty">This request is already closed.</p>;
	return (
		<VaultSetupCard
			setup={setup}
			onSaved={() => void onSaved()}
			onDismiss={() => void dismissSetup(setup.id).then(request.refresh)}
		/>
	);
}

export function VaultPage({ setupId }: { setupId: string | null }) {
	const [items, vault] = useQuery<VaultItem[]>("/api/vault");
	const [adding, setAdding] = useState(0);
	const [error, setError] = useState<string>();
	const load = vault.refresh;

	const remove = async (name: string) => {
		const reply = await sendJson("DELETE", `/api/vault/items/${encodeURIComponent(name)}`);
		setError(reply.ok ? undefined : `Delete failed (${reply.status}).`);
		await load();
	};

	return (
		<div className="page">
			{error && <p className="error">{error}</p>}
			{setupId !== null && (
				<section>
					<h2>Requested by the agent</h2>
					<SetupRequest setupId={setupId} onSaved={load} />
				</section>
			)}
			<section>
				<h2>Secrets</h2>
				{items?.length === 0 && <p className="empty">None yet.</p>}
				{items?.map((item) => (
					<div key={item.id} className="card">
						<p>
							{handleOf(item.name)} <span className="muted">· {KIND_LABEL[item.kind]}</span>
						</p>
						<p className="muted">
							{item.label}
							{item.hint !== "" && ` · ${item.hint}`} ·{" "}
							{item.origins.length === 0 ? "no origins" : item.origins.join(", ")}
						</p>
						<div className="actions">
							<button type="button" className="quiet" onClick={() => remove(item.name)}>
								Delete
							</button>
						</div>
					</div>
				))}
			</section>
			<section>
				<h2>Add a secret</h2>
				<VaultForm key={adding} onSaved={() => void load().then(() => setAdding(adding + 1))} />
			</section>
		</div>
	);
}
