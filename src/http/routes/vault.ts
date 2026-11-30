import { NAME_PATTERN, parseAddVaultItem } from "../../agent/domains/vault/parse";
import type { VaultError } from "../../agent/domains/vault/types";
import { badRequest, errorResponse, ID, noContent, notFound, type Route, route, withJson } from "../router";

const VAULT_STATUS: Record<VaultError, 400 | 409 | 503> = { locked: 503, conflict: 409, invalid: 400 };

export const vaultRoutes: Route[] = [
	route("GET", "/api/vault/items", async ({ agent }) => Response.json(await agent.vaultItems())),
	route(
		"POST",
		"/api/vault/items",
		withJson(async ({ agent }, body) => {
			const input = parseAddVaultItem(body);
			if (!input.ok) return badRequest(input);
			const added = await agent.addVaultItem(input.value);
			if (!added.ok) return errorResponse(VAULT_STATUS[added.code], added.error);
			return Response.json(added.item, { status: added.created ? 201 : 200 });
		}),
	),
	route("DELETE", "/api/vault/items/:id", async ({ agent, id }) =>
		NAME_PATTERN.test(id) && (await agent.deleteVaultItem(id)) ? noContent() : notFound(),
	),
	route("GET", `/api/vault/setups/:id${ID}`, async ({ agent, id }) => {
		const setup = await agent.vaultSetup(id);
		return setup === undefined ? notFound() : Response.json(setup);
	}),
	route("POST", `/api/vault/setups/:id${ID}/dismiss`, async ({ agent, id }) =>
		(await agent.dismissVaultSetup(id)) ? noContent() : notFound(),
	),
];
