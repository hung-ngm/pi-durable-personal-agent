import type { MemoryResponse } from "../../../shared/contracts";
import { parsePersonalInfo } from "../../agent/domains/memory/personal-info";
import { type FactResult, parseFact } from "../../agent/domains/memory/profile";
import { parseWorkstreamSave } from "../../agent/domains/memory/workstreams";
import { badRequest, errorResponse, ID, noContent, notFound, type Route, route, withJson } from "../router";

const WORKSTREAM_ID = "([a-z0-9\\-]{1,80})";

function idempotencyKey(request: Request): string | null {
	const key = request.headers.get("Idempotency-Key");
	return key !== null && /^[A-Za-z0-9-]{1,64}$/.test(key) ? key : null;
}

function factResponse(result: FactResult, status: 200 | 201): Response {
	if (result.kind === "saved") return Response.json(result.fact, { status });
	return errorResponse(result.kind === "missing" ? 404 : 409, result.message);
}

export const memoryRoutes: Route[] = [
	route("GET", "/api/memory", async ({ agent }) => {
		const [memory, routines] = await Promise.all([agent.memory(), agent.routines()]);
		return Response.json({ ...memory, routines } satisfies MemoryResponse);
	}),
	route(
		"PUT",
		"/api/memory/personal-info",
		withJson(async ({ agent }, body) => {
			const info = parsePersonalInfo(body);
			return info.ok ? Response.json(await agent.setPersonalInfo(info.value)) : badRequest(info);
		}),
	),
	route(
		"POST",
		"/api/memory/facts",
		withJson(async ({ request, agent }, body) => {
			const key = idempotencyKey(request);
			if (key === null)
				return errorResponse(400, "Idempotency-Key: expected 1 to 64 letters, digits or dashes");
			const text = parseFact(body);
			return text.ok ? factResponse(await agent.addFact(text.value, key), 201) : badRequest(text);
		}),
	),
	route(
		"PUT",
		`/api/memory/facts/:id${ID}`,
		withJson(async ({ agent, id }, body) => {
			const text = parseFact(body);
			return text.ok ? factResponse(await agent.replaceFact(id, text.value), 200) : badRequest(text);
		}),
	),
	route("DELETE", `/api/memory/facts/:id${ID}`, async ({ agent, id }) =>
		(await agent.forgetFact(id)) ? noContent() : notFound(),
	),
	route(
		"PUT",
		`/api/memory/workstreams/:id${WORKSTREAM_ID}`,
		withJson(async ({ agent, id }, body) => {
			const input = parseWorkstreamSave({ ...body, id });
			if (!input.ok) return badRequest(input);
			const saved = await agent.saveWorkstream(input.value);
			return saved.ok ? Response.json(saved.record) : errorResponse(409, saved.error);
		}),
	),
	route("DELETE", `/api/memory/workstreams/:id${WORKSTREAM_ID}`, async ({ agent, id }) =>
		(await agent.forgetWorkstream(id)) ? noContent() : notFound(),
	),
];
