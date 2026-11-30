import { WorkerEntrypoint } from "cloudflare:workers";
import { log } from "../lib/log";
import { errorText } from "../lib/parse";

export type EgressProps = { ownerId: string };

export class SandboxEgress extends WorkerEntrypoint<Env, EgressProps> {
	override async fetch(request: Request): Promise<Response> {
		try {
			return await this.env.USER_AGENT.getByName(this.ctx.props.ownerId).egress(request);
		} catch (error) {
			const host = new URL(request.url).hostname;
			const why = errorText(error);
			log({ event: "sandbox_egress_failed", host, error: why });
			return new Response(`The agent could not decide on the request to ${host}: ${why}\n`, { status: 502 });
		}
	}
}
