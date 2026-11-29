import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../src/agent/db";
import { DENIED_HEADER, planEgress } from "../src/agent/sandbox/egress";
import { allowHosts, type Host, parseHost } from "../src/agent/sandbox/hosts";
import { SandboxEgress } from "../src/sandbox/egress";
import { fakeHost } from "./helpers";
import type { UserAgent } from "./worker";

const ALLOWED = new Set(["example.com", "api.github.com"]);

function host(name: string): Host {
	const parsed = parseHost(name);
	if (!parsed.ok) throw new Error(parsed.error);
	return parsed.host;
}

let restore: (() => void) | undefined;
afterEach(() => {
	restore?.();
	restore = undefined;
});

function agent(allowed: string[] = []) {
	const stub = env.USER_AGENT.getByName(`egress-${crypto.randomUUID()}`);
	return {
		ready: () =>
			runInDurableObject(stub, async (_instance, state) => {
				await allowHosts(await openDb(state.storage), allowed.map(host), 1);
			}),
		egress: (url: string, init?: RequestInit) =>
			runInDurableObject(stub, async (instance: UserAgent) => {
				const response = await instance.egress(new Request(url, init));
				return {
					status: response.status,
					location: response.headers.get("location"),
					denied: response.headers.get(DENIED_HEADER),
					body: await response.text(),
				};
			}),
	};
}

describe("planEgress", () => {
	it.each([
		["https://example.com/a?b=c", "forward"],
		["http://example.com/", "forward"],
		["https://EXAMPLE.com./", "forward"],
		["https://example.com:443/", "forward"],
		["http://example.com:80/", "forward"],
		["http://example.com:443/", "forward"],
		["https://api.github.com/user", "forward"],
		["https://github.com/", "host"],
		["https://evil-example.com/", "host"],
		["https://example.com.evil.test/", "host"],
		["https://sub.example.com/", "host"],
		["https://example.com:8443/", "host"],
		["http://example.com:8080/", "host"],
		["http://1.1.1.1/", "host"],
		["http://0x7f.1/", "host"],
		["http://[::1]/", "host"],
		["ftp://example.com/", "scheme"],
	])("%s is %s", (url, expected) => {
		const plan = planEgress(new URL(url), ALLOWED);
		expect(plan.kind === "forward" ? plan.kind : plan.code).toBe(expected);
	});

	it("names the host and the approval tool when it denies", () => {
		const plan = planEgress(new URL("https://Registry.npmjs.org./x"), ALLOWED);
		expect(plan).toEqual({
			kind: "deny",
			code: "host",
			reason:
				"registry.npmjs.org is not an approved host. Ask the owner to approve it with sandbox_allow_host, then run the command again.",
		});
	});

	it("forwards with no secrets yet", () => {
		expect(planEgress(new URL("https://example.com/"), ALLOWED)).toEqual({ kind: "forward", secrets: [] });
	});
});

describe("parseHost", () => {
	it("stores a name in lower case with no trailing dot", () => {
		expect(parseHost(" Registry.NPMjs.org. ")).toEqual({ ok: true, host: "registry.npmjs.org" });
		expect(parseHost("xn--bcher-kva.example")).toEqual({ ok: true, host: "xn--bcher-kva.example" });
	});

	it.each([
		["1.1.1.1", "IP address"],
		["10.0.0.300", "IP address"],
		["::1", "IP address"],
		["[2606:4700::1111]", "IP address"],
		["*.example.com", "wildcard"],
		["example.com:443", "port"],
		["https://example.com", "port"],
		["example.com/path", "path"],
		["localhost", "no dot"],
		["exa_mple.com", "not a DNS name"],
		["-example.com", "not a DNS name"],
		["example..com", "not a DNS name"],
		[`${"a".repeat(64)}.com`, "not a DNS name"],
	])("refuses %s", (name, why) => {
		const parsed = parseHost(name);
		expect(parsed.ok).toBe(false);
		expect(parsed.ok ? "" : parsed.error).toContain(why);
	});
});

describe("UserAgent.egress", () => {
	it("denies a host that is not approved with 403, the header and a body naming the host", async () => {
		const origin = fakeHost("example.com", () => new Response("never"));
		restore = origin.restore;
		const { ready, egress } = agent();
		await ready();

		expect(await egress("https://example.com/secret-path?q=1")).toEqual({
			status: 403,
			location: null,
			denied: "host",
			body: "example.com is not an approved host. Ask the owner to approve it with sandbox_allow_host, then run the command again.\n",
		});
		expect(origin.calls).toEqual([]);
	});

	it("returns the origin's answer for an approved host, without following a redirect", async () => {
		const origin = fakeHost(["example.com", "elsewhere.test"], ({ url, method, text }) =>
			url.pathname === "/moved"
				? new Response(null, { status: 302, headers: { location: "https://elsewhere.test/" } })
				: new Response(`${method} ${url.pathname} ${text}`),
		);
		restore = origin.restore;
		const { ready, egress } = agent(["example.com"]);
		await ready();

		expect(await egress("https://example.com/echo", { method: "POST", body: "payload" })).toEqual({
			status: 200,
			location: null,
			denied: null,
			body: "POST /echo payload",
		});
		expect(await egress("https://example.com/moved")).toMatchObject({
			status: 302,
			location: "https://elsewhere.test/",
		});
		expect(origin.calls.map((call) => [call.url.href, call.redirect])).toEqual([
			["https://example.com/echo", "manual"],
			["https://example.com/moved", "manual"],
		]);
	});

	it("drops an x-sandbox-denied header that the origin sends", async () => {
		const origin = fakeHost(
			"example.com",
			() => new Response("hi", { headers: { [DENIED_HEADER]: "host" } }),
		);
		restore = origin.restore;
		const { ready, egress } = agent(["example.com"]);
		await ready();

		expect(await egress("https://example.com/")).toEqual({
			status: 200,
			location: null,
			denied: null,
			body: "hi",
		});
	});

	it("answers 502 when the approved host cannot be reached", async () => {
		const origin = fakeHost("example.com", () => {
			throw new Error("connection refused");
		});
		restore = origin.restore;
		const { ready, egress } = agent(["example.com"]);
		await ready();

		expect(await egress("https://example.com/")).toMatchObject({
			status: 502,
			body: "The request to example.com failed: connection refused\n",
		});
	});
});

describe("SandboxEgress", () => {
	it("answers 502 when UserAgent.egress throws", async () => {
		const failing = {
			USER_AGENT: { getByName: () => ({ egress: () => Promise.reject(new Error("agent is gone")) }) },
		};
		const ctx = Object.assign(createExecutionContext(), { props: { ownerId: "owner" } });
		const entry = new SandboxEgress(ctx, failing as unknown as Env);

		const response = await entry.fetch(new Request("https://example.com/"));
		expect(response.status).toBe(502);
		expect(await response.text()).toBe(
			"The agent could not decide on the request to example.com: agent is gone\n",
		);
	});
});
