import type { ApiError } from "../../shared/contracts";
import type { UserAgent } from "../agent/user-agent";
import type { Parsed } from "../lib/parse";

type ErrorStatus = 400 | 401 | 403 | 404 | 405 | 409 | 503;

export function errorResponse(status: ErrorStatus, error: string, headers: HeadersInit = {}): Response {
	return Response.json({ error } satisfies ApiError, { status, headers });
}

export const notFound = () => errorResponse(404, "Not found");

export const noContent = () => new Response(null, { status: 204 });

export function badRequest(result: Parsed<unknown> & { ok: false }): Response {
	return errorResponse(400, result.error);
}

export type Context = {
	request: Request;
	env: Env;
	url: URL;
	id: string;
	owner: { userId: string; email: string };
	agent: DurableObjectStub<UserAgent>;
};

export type Route = { method: string; pattern: URLPattern; handle: (context: Context) => Promise<Response> };

export const route = (method: string, pathname: string, handle: Route["handle"]): Route => ({
	method,
	pattern: new URLPattern({ pathname }),
	handle,
});

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export const withJson =
	(handle: (context: Context, body: Record<string, unknown>) => Promise<Response>): Route["handle"] =>
	async (context) => {
		const body: unknown = await context.request.json().catch(() => null);
		return isObject(body) ? handle(context, body) : errorResponse(400, "expected a JSON object");
	};

export const ID = "([A-Za-z0-9\\-]{1,64})";

export async function dispatch(routes: readonly Route[], context: Omit<Context, "id">): Promise<Response> {
	const { request, url } = context;
	const matches = routes.filter((candidate) => candidate.pattern.test({ pathname: url.pathname }));
	if (matches.length === 0) return notFound();
	const found = matches.find((candidate) => candidate.method === request.method);
	if (found === undefined)
		return errorResponse(405, `${request.method} is not allowed here`, {
			Allow: matches.map((candidate) => candidate.method).join(", "),
		});
	return found.handle({
		...context,
		id: found.pattern.exec({ pathname: url.pathname })?.pathname.groups.id ?? "",
	});
}
