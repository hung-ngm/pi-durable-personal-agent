import type { DomainExtension } from "#agent/core/extension";
import { calendarTools } from "./calendar";
import { contactsTools } from "./contacts";
import { gmailTools } from "./gmail";
import type { GoogleDeps } from "./shared";

export type { GoogleDeps } from "./shared";

export function googleExtension(deps: GoogleDeps): DomainExtension {
	return { name: "google", tools: [...gmailTools(deps), ...calendarTools(deps), ...contactsTools(deps)] };
}
