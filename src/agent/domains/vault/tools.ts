import { obj, oneOf, str } from "@earendil-works/pi-schema";
import { handleOf } from "../../../../shared/contracts";
import type { Db } from "../../core/db";
import { inputChannel } from "../../core/inbound";
import { appTool, text } from "../../core/tools";
import { canonicalOrigin, NAME_PATTERN } from "./parse";
import { requestSetup } from "./setups";
import type { Vault } from "./vault";

const SetupParameters = obj({
	kind: oneOf(["login", "card", "note"], {
		description: "login: username and password. note: one secret string.",
	}),
	name: str({ description: "The handle name: 1 to 40 lowercase letters, digits or dashes, such as github." }),
	label: str({ maxLength: 80, description: "What the secret is for, shown to the owner." }),
	origin: str({
		description: "The exact https origin that will receive the secret, such as https://github.com.",
	}),
});

export type VaultToolDeps = { db: Db; now(): number; vault: Vault; syncUi(): Promise<void>; appUrl: string };

export function vaultTools(deps: VaultToolDeps) {
	return [
		appTool({
			name: "vault_list",
			modes: ["chat", "routine", "browser"],
			risk: "none",
			description:
				"List the owner's vault secrets as handles such as {{vault:github}}, with kind, label, account hint and allowed origins. Values are never shown.",
			parameters: obj({}),
			replay: "safe",
			async execute() {
				const items = await deps.vault.list();
				if (items.length === 0) return text("The vault is empty.");
				return text(
					items
						.map(
							(item) =>
								`${handleOf(item.name)} ${item.kind}, ${item.label}${item.hint === "" ? "" : `, ${item.hint}`}, origins: ${item.origins.length === 0 ? "none, so it cannot be used" : item.origins.join(" ")}`,
						)
						.join("\n"),
				);
			},
		}),
		appTool({
			name: "request_vault_setup",
			modes: ["chat", "routine"],
			risk: "audit",
			description:
				"Ask the owner to store a secret in the vault. The owner types it into a form the model never sees. Never ask for a secret value in chat.",
			parameters: SetupParameters,
			replay: "safe",
			async execute(args, api, context) {
				if (!NAME_PATTERN.test(args.name))
					return text("name must be 1 to 40 lowercase letters, digits or dashes.", true);
				const origin = canonicalOrigin(args.origin);
				if (origin === null)
					return text("origin must be an exact https origin, such as https://github.com.", true);
				const channel = await api.memo("channel", await inputChannel(api, context), context);
				const id = await api.memo("setup", crypto.randomUUID(), context);
				const setup = await requestSetup(
					deps.db,
					{
						id,
						kind: args.kind,
						name: args.name,
						label: args.label.trim(),
						origin,
						conversationId: api.conversationId,
						channel,
					},
					deps.now(),
				);
				if (setup === "exists")
					return text(`${handleOf(args.name)} already exists. Use it, or pick another name.`, true);
				await deps.syncUi();
				const fields = `${setup.kind} ${handleOf(setup.name)}, "${setup.label}", for ${setup.origin}`;
				if (channel === "web")
					return text(
						`A form for ${fields} is on the owner's screen. You will get a message when the owner saves or dismisses it.`,
					);
				return text(
					`Send the owner this link to a form for ${fields}: ${deps.appUrl}/vault?setup=${setup.id} You will get a message when the owner saves or dismisses it.`,
				);
			},
		}),
	];
}
