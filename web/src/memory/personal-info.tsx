import { Button } from "@web/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@web/components/ui/field";
import { Input } from "@web/components/ui/input";
import { useId, useState } from "react";
import type { PersonalInfo } from "../../../shared/contracts";
import { useBusy } from "../lib/busy";
import { sendJson } from "../lib/http";
import type { Done } from "./types";

const LABELS: Record<keyof PersonalInfo, string> = {
	firstName: "First name",
	lastName: "Last name",
	email: "Email",
	phone: "Phone",
	dateOfBirth: "Date of birth (YYYY-MM-DD)",
	addressLine1: "Address line 1",
	addressLine2: "Address line 2",
	city: "City",
	region: "Region",
	postalCode: "Postal code",
	countryCode: "Country code",
};

const FIELDS: (keyof PersonalInfo)[] = [
	"firstName",
	"lastName",
	"email",
	"phone",
	"dateOfBirth",
	"addressLine1",
	"addressLine2",
	"city",
	"region",
	"postalCode",
	"countryCode",
];

export function PersonalInfoForm({ info, onSaved }: { info: PersonalInfo; onSaved: Done }) {
	const id = useId();
	const [edited, setEdited] = useState<Record<string, string>>();
	const [busy, run] = useBusy();
	const draft = edited ?? Object.fromEntries(FIELDS.map((name) => [name, info[name] ?? ""]));
	const save = () =>
		run(async () => {
			const body = Object.fromEntries(FIELDS.map((name) => [name, draft[name]?.trim() || null]));
			const reply = await sendJson("PUT", "/api/memory/personal-info", body);
			await onSaved(reply);
			if (reply.ok) setEdited(undefined);
		});
	return (
		<FieldGroup className="grid gap-4 sm:grid-cols-2">
			{FIELDS.map((name) => (
				<Field key={name}>
					<FieldLabel htmlFor={`${id}-${name}`}>{LABELS[name]}</FieldLabel>
					<Input
						id={`${id}-${name}`}
						value={draft[name] ?? ""}
						onChange={(event) => setEdited({ ...draft, [name]: event.target.value })}
					/>
				</Field>
			))}
			<Field orientation="horizontal" className="sm:col-span-2">
				<Button disabled={busy || edited === undefined} onClick={() => void save()}>
					Save
				</Button>
			</Field>
		</FieldGroup>
	);
}
