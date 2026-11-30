import { IMAGE_ID } from "../../agent/domains/browser/images";
import { errorResponse, noContent, notFound, type Route, route } from "../router";

const TASK_ID = "([A-Za-z0-9\\-]{1,100})";

async function artifactImage(env: Env, userId: string, id: string): Promise<Response> {
	const image = IMAGE_ID.test(id) ? await env.USER_AGENT.getByName(userId).browserImage(id) : null;
	const object = image === null ? null : await env.FILES.get(image.key);
	if (image === null || object === null) return notFound();
	return new Response(object.body, {
		headers: {
			"Content-Type": image.mediaType,
			"Cache-Control": "private, max-age=86400",
			"Content-Security-Policy": "default-src 'none'",
			"X-Content-Type-Options": "nosniff",
		},
	});
}

export const browserRoutes: Route[] = [
	route("POST", `/api/browser/tasks/:id${TASK_ID}/live-view`, async ({ agent, id }) => {
		const minted = await agent.browserLiveView(id);
		return "url" in minted ? Response.json(minted) : errorResponse(409, minted.error);
	}),
	route("POST", `/api/browser/tasks/:id${TASK_ID}/stop`, async ({ agent, id }) =>
		(await agent.stopBrowserTask(id)) ? noContent() : notFound(),
	),
	route("GET", "/api/artifacts/:id", ({ env, owner, id }) => artifactImage(env, owner.userId, id)),
];
