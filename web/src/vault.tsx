import { type FormEvent, useCallback, useEffect, useState } from "react";
import type { VaultItem, VaultKind, VaultSetup } from "../../src/agent/vault/types";

const KIND_LABEL: Record<VaultKind, string> = { login: "Login", card: "Card", note: "Note" };
const KINDS: VaultKind[] = ["login", "card", "note"];

const SECRET_FIELDS: Record<VaultKind, { key: string; label: string; secret: boolean }[]> = {
	login: [
		{ key: "username", label: "Username", secret: false },
		{ key: "password", label: "Password", secret: true },
	],
	card: [
		{ key: "number", label: "Card number", secret: true },
		{ key: "holder", label: "Name on card", secret: false },
		{ key: "expMonth", label: "Expiry month (1 to 12)", secret: false },
		{ key: "expYear", label: "Expiry year (YYYY)", secret: false },
		{ key: "code", label: "Security code", secret: true },
		{ key: "postalCode", label: "Billing postal code", secret: false },
	],
	note: [{ key: "value", label: "Secret", secret: true }],
};

export const handleOf = (name: string) => `{{vault:${name}}}`;

function originsOf(text: string): string[] {
	return text
		.split(/[\s,]+/)
		.map((origin) => origin.trim())
		.filter((origin) => origin !== "");
}

function payloadOf(kind: VaultKind, fields: Record<string, string>) {
	const value = (key: string) => fields[key] ?? "";
	if (kind === "login") return { kind, username: value("username"), password: value("password") };
	if (kind === "note") return { kind, value: value("value") };
	return {
		kind,
		number: value("number"),
		holder: value("holder"),
		expMonth: Number(value("expMonth")),
		expYear: Number(value("expYear")),
		code: value("code"),
		postalCode: value("postalCode"),
	};
}

export function VaultForm({
	setup,
	onSaved,
	onDismiss,
}: {
	setup?: VaultSetup;
	onSaved: (item: VaultItem) => void;
	onDismiss?: () => void;
}) {
	const [kind, setKind] = useState<VaultKind>(setup?.kind ?? "login");
	const [name, setName] = useState(setup?.name ?? "");
	const [label, setLabel] = useState(setup?.label ?? "");
	const [origins, setOrigins] = useState(setup?.origin ?? "");
	const [fields, setFields] = useState<Record<string, string>>({});
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [saved, setSaved] = useState<string>();

	const save = async (event: FormEvent) => {
		event.preventDefault();
		setBusy(true);
		setError(undefined);
		const response = await fetch("/api/vault/items", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: name.trim(),
				label: label.trim(),
				origins: originsOf(origins),
				payload: payloadOf(kind, fields),
				...(setup === undefined ? {} : { setupId: setup.id }),
			}),
		});
		setBusy(false);
		if (response.ok) {
			const item: VaultItem = await response.json();
			setFields({});
			setSaved(item.name);
			onSaved(item);
			return;
		}
		const body: { error?: string } | null = await response.json().catch(() => null);
		setError(body?.error ?? `Save failed (${response.status}).`);
	};

	if (saved !== undefined)
		return (
			<section className="card vault" aria-label="Vault secret saved">
				<p>Saved as {handleOf(saved)}</p>
			</section>
		);
	const list = originsOf(origins);
	return (
		<form className="card vault fields" aria-label="Add a vault secret" onSubmit={save}>
			{setup !== undefined && (
				<p>
					The agent asks for a {KIND_LABEL[setup.kind].toLowerCase()}: {setup.label}
				</p>
			)}
			{setup === undefined && (
				<label>
					<span className="muted">Kind</span>
					<select
						value={kind}
						onChange={(event) => setKind(KINDS.find((option) => option === event.target.value) ?? "login")}
					>
						{KINDS.map((option) => (
							<option key={option} value={option}>
								{KIND_LABEL[option]}
							</option>
						))}
					</select>
				</label>
			)}
			<label>
				<span className="muted">Handle name (lowercase letters, digits, dashes)</span>
				<input value={name} onChange={(event) => setName(event.target.value)} />
			</label>
			<label>
				<span className="muted">Label</span>
				<input value={label} onChange={(event) => setLabel(event.target.value)} />
			</label>
			<label>
				<span className="muted">Allowed origins, such as https://github.com</span>
				<input value={origins} onChange={(event) => setOrigins(event.target.value)} />
			</label>
			{SECRET_FIELDS[kind].map((field) => (
				<label key={field.key}>
					<span className="muted">{field.label}</span>
					<input
						type={field.secret ? "password" : "text"}
						autoComplete="off"
						value={fields[field.key] ?? ""}
						onChange={(event) => setFields({ ...fields, [field.key]: event.target.value })}
					/>
				</label>
			))}
			<p className="muted">
				{list.length === 0
					? "No origins: the agent cannot use this secret anywhere."
					: `Saving lets the agent use this secret only on: ${list.join(", ")}`}
			</p>
			{error && <p className="error">{error}</p>}
			<div className="actions">
				<button type="submit" disabled={busy || name.trim() === ""}>
					Save
				</button>
				{onDismiss !== undefined && (
					<button type="button" className="quiet" onClick={onDismiss}>
						Dismiss
					</button>
				)}
			</div>
		</form>
	);
}

async function dismiss(id: string): Promise<void> {
	await fetch(`/api/vault/setups/${encodeURIComponent(id)}/dismiss`, { method: "POST" });
}

export function VaultSetupCard({ setup }: { setup: VaultSetup }) {
	return <VaultForm setup={setup} onSaved={() => undefined} onDismiss={() => void dismiss(setup.id)} />;
}

export function VaultPage({ setupId }: { setupId: string | null }) {
	const [items, setItems] = useState<VaultItem[]>();
	const [setup, setSetup] = useState<VaultSetup | null>();
	const [adding, setAdding] = useState(0);
	const [error, setError] = useState<string>();

	const load = useCallback(async () => {
		const response = await fetch("/api/vault");
		if (!response.ok) return;
		const listed: VaultItem[] = await response.json();
		setItems(listed);
	}, []);
	useEffect(() => {
		void load();
	}, [load]);
	useEffect(() => {
		if (setupId === null) return;
		void fetch(`/api/vault/setups/${encodeURIComponent(setupId)}`).then(async (response) => {
			const found: VaultSetup | null = response.ok ? await response.json() : null;
			setSetup(found);
		});
	}, [setupId]);

	const remove = async (name: string) => {
		const response = await fetch(`/api/vault/items/${encodeURIComponent(name)}`, { method: "DELETE" });
		setError(response.ok ? undefined : `Delete failed (${response.status}).`);
		await load();
	};

	return (
		<div className="page">
			{error && <p className="error">{error}</p>}
			{setupId !== null && (
				<section>
					<h2>Requested by the agent</h2>
					{setup === null && <p className="empty">This request is already closed.</p>}
					{setup && (
						<VaultForm
							setup={setup}
							onSaved={load}
							onDismiss={() => void dismiss(setup.id).then(() => setSetup(null))}
						/>
					)}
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
