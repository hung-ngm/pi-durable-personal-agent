import { ownerId } from "./auth/auth";
import { handle } from "./http/app";

export { DirectoryBackupGateway } from "@cloudflare/sandbox";
export { UserAgent } from "./agent/user-agent";
export { SandboxEgress } from "./container/egress-entrypoint";
export { UserSandbox } from "./container/user-sandbox";

export default {
	fetch: (request, env, ctx) => handle(request, env, ctx, (owner) => env.USER_SANDBOX.getByName(owner)),
	async scheduled(_controller, env) {
		const owner = await ownerId(env);
		if (owner !== null) await env.USER_AGENT.getByName(owner).runAlarmIfLost();
	},
} satisfies ExportedHandler<Env>;
