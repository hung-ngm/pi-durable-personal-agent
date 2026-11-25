import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import { str } from "@earendil-works/pi-schema";
import type { GoogleResult } from "../../integrations/google-types";
import { text } from "./result";

export function googleFailure(
	result: Extract<GoogleResult, { ok: false }>,
	appUrl: string,
): ToolExecutionResult {
	const settings = `${appUrl}/settings`;
	switch (result.error) {
		case "unlinked":
			return text(`Google is not linked. Send the owner this link to link it: ${settings}`, true);
		case "relink":
			return text(
				`Google needs to be linked again (${result.detail}). Send the owner this link: ${settings}`,
				true,
			);
		case "rate_limited":
			return text("Google is rate limiting requests. Try again in a minute.", true);
		case "failed":
			return text(`The Google request failed: ${result.detail}.`, true);
	}
}

export const fields = (value: unknown): Record<string, unknown> =>
	typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : {};

export const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

export const ADDRESS = str({ minLength: 3, maxLength: 320, pattern: '^[^\\s@,;<>"]+@[^\\s@,;<>"]+$' });
