import { parseAuditCursor } from "#agent/core/effects";
import { parseHost } from "#agent/domains/sandbox";
import { badRequest, errorResponse, noContent, notFound, type Route, route } from "../router";

const CURSOR = "expected a before cursor";

export const activityRoutes: Route[] = [
	route("GET", "/api/activity", async ({ agent }) => Response.json(await agent.activity())),
	route("GET", "/api/activity/audit", async ({ agent, url }) => {
		const before = parseAuditCursor(url.searchParams.get("before") ?? "");
		if (before === undefined) return errorResponse(400, CURSOR);
		return Response.json(await agent.auditPage(before));
	}),
	route("DELETE", "/api/sandbox/hosts/:id", async ({ agent, id }) => {
		const parsed = parseHost(id);
		if (!parsed.ok) return badRequest(parsed);
		return (await agent.removeSandboxHost(parsed.host)) ? noContent() : notFound();
	}),
];
