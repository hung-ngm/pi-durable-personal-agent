import type { Db } from "../db";
import { logTiming } from "../tool-timing";
import { allowedHosts, canonicalHost, isIpAddress } from "./hosts";

export const DENIED_HEADER = "x-sandbox-denied";

const PORTS = new Set(["", "80", "443"]);
const LISTABLE = /^[a-z0-9.:[\]-]{1,253}$/;

export type Egress =
	| { kind: "deny"; code: "host" | "scheme" | "secret"; reason: string }
	| { kind: "forward"; secrets: readonly string[] };

const deny = (code: "host" | "scheme", reason: string): Egress => ({ kind: "deny", code, reason });

export function planEgress(url: URL, allowed: ReadonlySet<string>): Egress {
	if (url.protocol !== "https:" && url.protocol !== "http:")
		return deny("scheme", `The sandbox reaches only http and https, not ${url.protocol}.`);
	const host = canonicalHost(url.hostname);
	if (!PORTS.has(url.port))
		return deny("host", `The sandbox reaches only ports 80 and 443, not ${host}:${url.port}.`);
	if (isIpAddress(host))
		return deny(
			"host",
			`${host} is an IP address. The sandbox reaches only DNS names that the owner approved with sandbox_allow_host.`,
		);
	if (!allowed.has(host))
		return deny(
			"host",
			`${host} is not an approved host. Ask the owner to approve it with sandbox_allow_host, then run the command again.`,
		);
	return { kind: "forward", secrets: [] };
}

export type EgressDeps = {
	db: Db;
	now(): number;
	send(request: Request): Promise<Response>;
	denied(host: string): void;
};

export async function egress(deps: EgressDeps, request: Request): Promise<Response> {
	const begin = deps.now();
	const url = new URL(request.url);
	const host = canonicalHost(url.hostname);
	const logged = (decision: string, status: number) =>
		logTiming({ event: "sandbox_egress", host, decision, status, ms: deps.now() - begin });
	const allowed = await allowedHosts(deps.db);
	const plan = planEgress(url, allowed);
	if (plan.kind === "deny") {
		if (!allowed.has(host) && LISTABLE.test(host)) deps.denied(host);
		logged(`deny_${plan.code}`, 403);
		return new Response(`${plan.reason}\n`, { status: 403, headers: { [DENIED_HEADER]: plan.code } });
	}
	let response: Response;
	try {
		response = await deps.send(request);
	} catch (error) {
		logged("unreachable", 502);
		const why = (error instanceof Error ? error.message : String(error)).slice(0, 300);
		return new Response(`The request to ${host} failed: ${why}\n`, { status: 502 });
	}
	logged("forward", response.status);
	if (!response.headers.has(DENIED_HEADER)) return response;
	const headers = new Headers(response.headers);
	headers.delete(DENIED_HEADER);
	return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export type DeniedHosts = { add(host: string): void; mark(): number; since(mark: number): string[] };

export function deniedHosts(limit = 100): DeniedHosts {
	const recent: string[] = [];
	let total = 0;
	return {
		add(host) {
			recent.push(host);
			total += 1;
			if (recent.length > limit) recent.shift();
		},
		mark: () => total,
		since: (mark) => [...new Set(recent.slice(Math.max(0, recent.length - (total - mark))))],
	};
}
