import { compile, obj, oneOf, type Static, str } from "@earendil-works/pi-schema";
import { handleOf, type VaultPayload } from "../../../shared/contracts";
import { markVaultFilled } from "../browser/sessions";
import { canonicalOrigin, NAME_PATTERN } from "../vault/parse";
import {
	type BrowserDeps,
	kernelFailure,
	runFailure,
	runScript,
	sessionFor,
	sessionId,
	UNEXPECTED,
} from "./browser-shared";
import { appTool } from "./manifest";
import { text } from "./result";

const FILL_TIMEOUT_SECONDS = 10;

const FILL_ROLES = [
	"username",
	"password",
	"cc-name",
	"cc-number",
	"cc-exp",
	"cc-exp-month",
	"cc-exp-year",
	"cc-csc",
	"postal-code",
	"value",
] as const;

const FillRoleSchema = oneOf(FILL_ROLES);

type FillRole = Static<typeof FillRoleSchema>;

const isFillRole = compile(FillRoleSchema).check;

function fillValues(payload: VaultPayload): Partial<Record<FillRole, string>> {
	switch (payload.kind) {
		case "login":
			return { username: payload.username, password: payload.password };
		case "note":
			return { value: payload.value };
		case "card": {
			const month = String(payload.expMonth).padStart(2, "0");
			const year = String(payload.expYear);
			return {
				"cc-name": payload.holder,
				"cc-number": payload.number,
				"cc-exp": `${month}/${year.slice(-2)}`,
				"cc-exp-month": month,
				"cc-exp-year": year,
				"cc-csc": payload.code,
				"postal-code": payload.postalCode,
			};
		}
	}
}

const vaultName = (value: string) => /^\{\{vault:(.*)\}\}$/.exec(value.trim())?.[1] ?? value.trim();

const WRITER_NEEDED =
	'A login needs a writable browser. Create one with manage_browsers action "create" and save_changes: true at this page, focus the username or password field there, then call fill_from_vault again.';

const NO_FOCUS =
	"No form field has focus. Focus the username, password or card field, for example with a browser_act click, then call fill_from_vault again.";

const PAGE_CHANGED =
	"The page changed between finding the fields and filling them, so nothing was written. Focus the field again, then call fill_from_vault again.";

const FILL_FAILED = "The fill did not complete. Call browser_snapshot to see the form, then try again.";

function fillReport(fields: {
	kind: string;
	origin: string;
	filledClaims: readonly string[];
	success: boolean;
}) {
	return text(
		[
			`kind: ${fields.kind}`,
			`origin: ${fields.origin}`,
			`filledClaims: ${fields.filledClaims.length === 0 ? "none" : fields.filledClaims.join(", ")}`,
			`success: ${fields.success}`,
		].join("\n"),
		!fields.success,
	);
}

export function vaultFillTool(deps: BrowserDeps) {
	return appTool({
		name: "fill_from_vault",
		modes: ["browser"],
		risk: "audit",
		executionMode: "sequential",
		description:
			"Fill a vault secret into the form that holds the focused field. Focus the username, password or card field first. A login needs a browser created with save_changes: true. Returns the kind, the frame origin, the filled fields and success, never a value.",
		parameters: obj({
			session_id: sessionId,
			handle: str({
				minLength: 1,
				maxLength: 60,
				description: "A handle from vault_list, such as {{vault:github}}.",
			}),
		}),
		async execute(args, api) {
			const owned = await sessionFor(deps, api, args.session_id);
			if ("error" in owned) return owned.error;
			const name = vaultName(args.handle);
			const item = NAME_PATTERN.test(name)
				? (await deps.vault.list()).find((candidate) => candidate.name === name)
				: undefined;
			if (item === undefined) return text("That handle names no vault secret. Call vault_list.", true);
			if (item.kind === "login" && !owned.session.writer) return text(WRITER_NEEDED, true);
			const probe = await runScript(deps, owned, "probe", { kind: item.kind }, FILL_TIMEOUT_SECONDS);
			if (probe.kind !== "ok") return runFailure(probe);
			if (probe.value.status === "no_focus") return text(NO_FOCUS, true);
			if (probe.value.status === "no_fields")
				return text(`The focused form has no field for a ${item.kind}. Nothing was filled.`, true);
			const roles = probe.value.roles.filter(isFillRole);
			if (roles.length === 0) return UNEXPECTED;
			const origin = canonicalOrigin(probe.value.origin);
			if (origin === null)
				return text("The focused field is in a frame without an https origin. Nothing was filled.", true);
			const opened = await deps.vault.openSecret(item.name, { kind: "browser", origin });
			if (!opened.ok) return text(`${opened.error} Nothing was filled.`, true);
			const all = fillValues(opened.payload);
			const values = Object.fromEntries(
				roles.flatMap((role) => {
					const value = all[role];
					return value === undefined || value === "" ? [] : [[role, value]];
				}),
			);
			if (Object.keys(values).length === 0)
				return text(`${handleOf(item.name)} has no value for the focused fields. Nothing was filled.`, true);
			await markVaultFilled(deps.db, owned.session.id);
			const fill = await runScript(
				deps,
				owned,
				"fill",
				{ kind: item.kind, origin, frame: probe.value.frame, values },
				FILL_TIMEOUT_SECONDS,
			);
			if (fill.kind === "kernel") return kernelFailure(fill.failure);
			if (fill.kind !== "ok") return text(FILL_FAILED, true);
			if (fill.value.reason === "origin")
				return text(`The frame left ${origin} before the fill. Nothing was written.`, true);
			if (fill.value.reason === "frame") return text(PAGE_CHANGED, true);
			const filledClaims = fill.value.filledClaims.filter(isFillRole).filter((role) => role in values);
			const success = fill.value.success && filledClaims.length > 0;
			return fillReport({ kind: item.kind, origin, filledClaims, success });
		},
	});
}
