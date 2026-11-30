import { parseEntryQuery } from "../../channels/web-socket";
import { errorResponse, type Route, route } from "../router";

export const chatRoutes: Route[] = [
	route("GET", "/api/chat/entries", async ({ url, agent }) => {
		const query = parseEntryQuery(url.searchParams);
		if (query === null)
			return errorResponse(
				400,
				"expected order=descending&max=<id>, or order=ascending&min=<id>&max=<id> with min <= max",
			);
		return new Response(await agent.entries(query), { headers: { "Content-Type": "application/json" } });
	}),
	route("GET", "/api/chat", ({ request, agent }) => agent.fetch(request)),
];
