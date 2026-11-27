import type { JsonObject, JsonValue } from "@earendil-works/pi-ai";

export type Risk = "approve" | "audit";

export const POLICY: Readonly<Record<string, Risk>> = {
	calendar_create_event: "approve",
	manage_browsers: "audit",
	dev_risky_echo: "approve",
	dev_vault_echo: "audit",
	fill_from_vault: "audit",
	gmail_create_draft: "audit",
	gmail_send: "approve",
	request_approval: "approve",
	send_message: "audit",
	web_fetch: "audit",
};

export function riskOf(tool: string): Risk | undefined {
	return Object.hasOwn(POLICY, tool) ? POLICY[tool] : undefined;
}

const isList = (value: JsonValue): value is readonly JsonValue[] => Array.isArray(value);

export function canonicalJson(value: JsonValue | undefined): string {
	if (value === undefined) return "null";
	if (isList(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const object: JsonObject = value;
		const fields = Object.keys(object)
			.filter((key) => object[key] !== undefined)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`);
		return `{${fields.join(",")}}`;
	}
	return JSON.stringify(value);
}

export async function actionHash(tool: string, args: JsonObject): Promise<string> {
	const bytes = new TextEncoder().encode(canonicalJson({ tool, args }));
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
