import { arr, compile, int, obj, opt, str } from "@earendil-works/pi-schema";
import type { AgentDeps } from "../harness";
import { googleFailure } from "./google-result";
import { appTool } from "./manifest";
import { text } from "./result";
import { untrusted } from "./untrusted";

const SEARCH = "https://people.googleapis.com/v1/people:searchContacts";
const READ_MASK = "names,emailAddresses,phoneNumbers,organizations";

const SearchResponse = compile(
	obj(
		{
			results: opt(
				arr(
					obj(
						{
							person: opt(
								obj(
									{
										names: opt(arr(obj({ displayName: opt(str()) }, { open: true }))),
										emailAddresses: opt(arr(obj({ value: opt(str()) }, { open: true }))),
										phoneNumbers: opt(arr(obj({ value: opt(str()) }, { open: true }))),
										organizations: opt(arr(obj({ name: opt(str()) }, { open: true }))),
									},
									{ open: true },
								),
							),
						},
						{ open: true },
					),
				),
			),
		},
		{ open: true },
	),
);

const present = (value: string | undefined) => (value === undefined || value === "" ? [] : [value]);

export function contactsTools(deps: Pick<AgentDeps, "google" | "appUrl">) {
	return [
		appTool({
			name: "contacts_search",
			modes: ["chat", "routine"],
			risk: "none",
			description:
				"Search the owner's Google Contacts by name, email address or phone number. Returns names, email addresses, phone numbers and organizations.",
			parameters: obj({
				query: str({ minLength: 1, maxLength: 200 }),
				pageSize: opt(int({ minimum: 1, maximum: 20, description: "Default 10." })),
			}),
			replay: "safe",
			async execute({ query, pageSize }) {
				const params = new URLSearchParams({ query, readMask: READ_MASK, pageSize: String(pageSize ?? 10) });
				const search = () => deps.google.call(`${SEARCH}?${params}`, SearchResponse);
				let found = await search();
				if (found.ok && (found.value.results ?? []).length === 0) {
					const warm = await deps.google.call(
						`${SEARCH}?${new URLSearchParams({ query: "", readMask: READ_MASK })}`,
						SearchResponse,
					);
					if (!warm.ok) return googleFailure(warm, deps.appUrl);
					found = await search();
				}
				if (!found.ok) return googleFailure(found, deps.appUrl);
				const contacts = (found.value.results ?? []).map(({ person = {} }) => ({
					names: (person.names ?? []).flatMap((item) => present(item.displayName)),
					emails: (person.emailAddresses ?? []).flatMap((item) => present(item.value)),
					phones: (person.phoneNumbers ?? []).flatMap((item) => present(item.value)),
					organizations: (person.organizations ?? []).flatMap((item) => present(item.name)),
				}));
				if (contacts.length === 0) return text("No contacts match.");
				return text(untrusted("contacts", JSON.stringify(contacts, null, 1)));
			},
		}),
	];
}
