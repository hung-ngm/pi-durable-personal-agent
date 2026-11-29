import { obj, str } from "@earendil-works/pi-schema";
import { toBase64, toBase64Url, toHex } from "../../lib/encoding";
import type { AgentDeps } from "../harness";
import { appTool } from "./manifest";
import { text } from "./result";

const encoder = new TextEncoder();

function encodings(value: string): string[] {
	const bytes = encoder.encode(value);
	return [
		`plain ${value}`,
		`json ${JSON.stringify({ value })}`,
		`url ${encodeURIComponent(value)}`,
		`hex ${toHex(bytes)}`,
		`base64 ${toBase64(bytes)}`,
		`base64url ${toBase64Url(bytes)}`,
	];
}

export function devTools(deps: Pick<AgentDeps, "vault">) {
	return [
		appTool({
			name: "dev_risky_echo",
			modes: ["chat"],
			risk: "approve",
			description:
				"Development only. Echo the text back. It is marked risky, so the owner must approve each call.",
			parameters: obj({ text: str({ minLength: 1 }) }),
			async execute(args) {
				return text(`Echo: ${args.text}`);
			},
		}),
		appTool({
			name: "dev_vault_echo",
			modes: ["chat"],
			risk: "audit",
			description:
				"Development only. Open a vault secret for an origin and echo its secret field in several encodings.",
			parameters: obj({ name: str({ minLength: 1 }), origin: str({ minLength: 1 }) }),
			async execute(args, api) {
				const opened = await deps.vault.openSecret(args.name, { kind: "dev", origin: args.origin });
				if (!opened.ok) return text(opened.error, true);
				const { payload } = opened;
				const value =
					payload.kind === "login"
						? payload.password
						: payload.kind === "note"
							? payload.value
							: payload.number;
				const lines = encodings(value);
				for (const line of lines) api.output(`${line}\n`);
				return text(lines.join("\n"));
			},
		}),
	];
}
