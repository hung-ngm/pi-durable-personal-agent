export { UserAgent } from "./agent/user-agent";
export { Sandbox } from "./sandbox/sandbox-do";

export default {
	async fetch(request) {
		const url = new URL(request.url);
		if (url.pathname === "/health") return Response.json({ ok: true });
		return new Response("Not found", { status: 404 });
	},
	async scheduled() {},
} satisfies ExportedHandler<Env>;
