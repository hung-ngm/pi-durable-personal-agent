import { previewRequest } from "../agent/domains/sandbox/ports";
import { logTiming } from "../agent/tool-kit";
import { ownerId } from "../auth/auth";
import type { Sandbox } from "../sandbox/user-sandbox";

export type SandboxOf = (ownerId: string) => Pick<Sandbox, "fetch">;

const NO_PREVIEW = "This preview link is not valid or has expired. Ask the agent for a new link.\n";

const NO_ANSWER = "The sandbox did not answer this link. Ask the agent to check that the server runs.\n";

const plain = (status: 404 | 502, text: string) =>
	new Response(text, {
		status,
		headers: { "content-type": "text/plain; charset=utf-8", "referrer-policy": "no-referrer" },
	});

const noPreview = () => plain(404, NO_PREVIEW);

export async function preview(request: Request, env: Env, token: string | null, sandboxOf: SandboxOf) {
	if (token === null) return noPreview();
	const begin = performance.now();
	const owner = await ownerId(env);
	const found = performance.now();
	const target = owner === null ? null : await env.USER_AGENT.getByName(owner).previewTarget(token);
	const looked = performance.now();
	const log = (status: number, forwarded = looked) =>
		logTiming({
			event: "sandbox_preview",
			status,
			ownerMs: Math.round(found - begin),
			tokenMs: Math.round(looked - found),
			forwardMs: Math.round(forwarded - looked),
		});
	if (owner === null || target === null) {
		log(404);
		return noPreview();
	}
	const response = await sandboxOf(owner)
		.fetch(previewRequest(request, target.port, target.sessionId))
		.catch(() => plain(502, NO_ANSWER));
	log(response.status, performance.now());
	if (response.webSocket !== null) return response;
	const answer = new Response(response.body, response);
	answer.headers.set("referrer-policy", "no-referrer");
	return answer;
}
