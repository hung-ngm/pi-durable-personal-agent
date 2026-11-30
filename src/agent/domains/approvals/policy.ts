import type { JsonObject, JsonValue } from "@earendil-works/pi-ai";
import { sha256Hex } from "../../../lib/encoding";

export type Risk = "approve" | "audit";

export type ToolRisk = "none" | Risk;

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
	return sha256Hex(canonicalJson({ tool, args }));
}
