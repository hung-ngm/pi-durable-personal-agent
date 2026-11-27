import { Alert, AlertDescription } from "@web/components/ui/alert";
import { Button } from "@web/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel, FieldTitle } from "@web/components/ui/field";
import { Input } from "@web/components/ui/input";
import { ToggleGroup, ToggleGroupItem } from "@web/components/ui/toggle-group";
import { CircleAlertIcon, CircleCheckIcon } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import type { VaultItem, VaultKind, VaultSetup } from "../../../src/agent/vault/types";
import { sendJson } from "../lib/http";

export const KIND_LABEL: Record<VaultKind, string> = { login: "Login", card: "Card", note: "Note" };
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
	const id = useId();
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
		const reply = await sendJson<VaultItem>("POST", "/api/vault/items", {
			name: name.trim(),
			label: label.trim(),
			origins: originsOf(origins),
			payload: payloadOf(kind, fields),
			...(setup === undefined ? {} : { setupId: setup.id }),
		});
		setBusy(false);
		if (reply.ok && reply.body !== undefined) {
			setFields({});
			setSaved(reply.body.name);
			onSaved(reply.body);
			return;
		}
		setError((reply.ok ? undefined : reply.error) ?? `Save failed (${reply.status}).`);
	};

	if (saved !== undefined)
		return (
			<Alert aria-label="Vault secret saved">
				<CircleCheckIcon />
				<AlertDescription>Saved as {handleOf(saved)}</AlertDescription>
			</Alert>
		);
	const list = originsOf(origins);
	return (
		<form aria-label="Add a vault secret" onSubmit={save}>
			<FieldGroup className="gap-4">
				{setup === undefined && (
					<Field>
						<FieldTitle id={`${id}-kind`}>Kind</FieldTitle>
						<ToggleGroup
							aria-labelledby={`${id}-kind`}
							variant="outline"
							value={[kind]}
							onValueChange={(value) => setKind(KINDS.find((option) => option === value[0]) ?? kind)}
						>
							{KINDS.map((option) => (
								<ToggleGroupItem key={option} value={option}>
									{KIND_LABEL[option]}
								</ToggleGroupItem>
							))}
						</ToggleGroup>
					</Field>
				)}
				<Field>
					<FieldLabel htmlFor={`${id}-name`}>Handle name</FieldLabel>
					<Input id={`${id}-name`} value={name} onChange={(event) => setName(event.target.value)} />
					<FieldDescription>Lowercase letters, digits and dashes.</FieldDescription>
				</Field>
				<Field>
					<FieldLabel htmlFor={`${id}-label`}>Label</FieldLabel>
					<Input id={`${id}-label`} value={label} onChange={(event) => setLabel(event.target.value)} />
				</Field>
				<Field>
					<FieldLabel htmlFor={`${id}-origins`}>Allowed origins</FieldLabel>
					<Input
						id={`${id}-origins`}
						placeholder="https://github.com"
						value={origins}
						onChange={(event) => setOrigins(event.target.value)}
					/>
					<FieldDescription>
						{list.length === 0
							? "No origins: the agent cannot use this secret anywhere."
							: `Saving lets the agent use this secret only on: ${list.join(", ")}`}
					</FieldDescription>
				</Field>
				{SECRET_FIELDS[kind].map((field) => (
					<Field key={field.key}>
						<FieldLabel htmlFor={`${id}-${field.key}`}>{field.label}</FieldLabel>
						<Input
							id={`${id}-${field.key}`}
							type={field.secret ? "password" : "text"}
							autoComplete="off"
							value={fields[field.key] ?? ""}
							onChange={(event) => setFields({ ...fields, [field.key]: event.target.value })}
						/>
					</Field>
				))}
				{error && (
					<Alert variant="destructive">
						<CircleAlertIcon />
						<AlertDescription>{error}</AlertDescription>
					</Alert>
				)}
				<Field orientation="horizontal">
					<Button type="submit" disabled={busy || name.trim() === ""}>
						Save
					</Button>
					{onDismiss !== undefined && (
						<Button type="button" variant="outline" onClick={onDismiss}>
							Dismiss
						</Button>
					)}
				</Field>
			</FieldGroup>
		</form>
	);
}
