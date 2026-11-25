import { defineTool } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { AgentDeps } from "../harness";
import { fields, googleFailure, list, textOf } from "./google-result";
import { text } from "./result";
import { untrusted } from "./untrusted";

const SEARCH = "https://people.googleapis.com/v1/people:searchContacts";
const READ_MASK = "names,emailAddresses,phoneNumbers,organizations";

const values = (items: unknown, key: string) =>
	list(items)
		.map((item) => textOf(fields(item)[key]))
		.filter((value) => value !== "");

export function contactsTools(deps: Pick<AgentDeps, "google" | "appUrl">) {
	return [
		defineTool({
			name: "contacts_search",
			description:
				"Search the owner's Google Contacts by name, email address or phone number. Returns names, email addresses, phone numbers and organizations.",
			parameters: obj({
				query: str({ minLength: 1, maxLength: 200 }),
				pageSize: opt(int({ minimum: 1, maximum: 20, description: "Default 10." })),
			}),
			replay: "safe",
			async execute({ query, pageSize }) {
				const warm = await deps.google.call(
					`${SEARCH}?${new URLSearchParams({ query: "", readMask: READ_MASK })}`,
				);
				if (!warm.ok) return googleFailure(warm, deps.appUrl);
				const params = new URLSearchParams({ query, readMask: READ_MASK, pageSize: String(pageSize ?? 10) });
				const found = await deps.google.call(`${SEARCH}?${params}`);
				if (!found.ok) return googleFailure(found, deps.appUrl);
				const contacts = list(fields(found.value).results).map((result) => {
					const person = fields(fields(result).person);
					return {
						names: values(person.names, "displayName"),
						emails: values(person.emailAddresses, "value"),
						phones: values(person.phoneNumbers, "value"),
						organizations: values(person.organizations, "name"),
					};
				});
				if (contacts.length === 0) return text("No contacts match.");
				return text(untrusted("contacts", JSON.stringify(contacts, null, 1)));
			},
		}),
	];
}
