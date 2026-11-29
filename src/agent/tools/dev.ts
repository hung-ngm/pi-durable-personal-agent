import { obj, str } from "@earendil-works/pi-schema";
import { base64 } from "../../base64";
import type { AgentDeps } from "../harness";
import { appTool } from "./manifest";
import { text } from "./result";

const encoder = new TextEncoder();

function encodings(value: string): string[] {
	const bytes = encoder.encode(value);
	const encoded = base64(bytes);
	return [
		`plain ${value}`,
		`json ${JSON.stringify({ value })}`,
		`url ${encodeURIComponent(value)}`,
		`hex ${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`,
		`base64 ${encoded}`,
		`base64url ${encoded.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")}`,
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
