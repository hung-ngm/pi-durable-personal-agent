import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../../src/agent/core/db";
import { DENIED_HEADER, MAX_SECRET_RESPONSE_BYTES, planEgress } from "../../src/agent/domains/sandbox/egress";
import { allowHosts, type Host, parseHost } from "../../src/agent/domains/sandbox/hosts";
import type { AddVaultItem } from "../../src/agent/domains/vault/types";
import { SandboxEgress } from "../../src/container/egress-entrypoint";
import { storedText } from "../support/agent";
import { fakeHost } from "../support/hosts";
import type { UserAgent } from "../worker";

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
		const plan = planEgress(new URL(url), new Headers(), ALLOWED);
		expect(plan.kind === "forward" ? plan.kind : plan.code).toBe(expected);
	});

	it("names the host and the approval tool when it denies", () => {
		const plan = planEgress(new URL("https://Registry.npmjs.org./x"), new Headers(), ALLOWED);
		expect(plan).toEqual({
			kind: "deny",
			code: "host",
			reason:
				"registry.npmjs.org is not an approved host. Ask the owner to approve it with sandbox_allow_host, then run the command again.",
		});
	});

	it.each([
		[{ authorization: "Bearer {{vault:github}}" }, ["github"]],
		[{ "x-a": "{{vault:one}} {{vault:two}}", "x-b": "{{vault:one}}" }, ["one", "two"]],
		[{ "x-a": "{{vault:Not_A_Name}} {{vault:}} {vault:x}" }, []],
	])("finds the vault handles in %o", (headers, secrets) => {
		expect(planEgress(new URL("https://api.github.com/"), new Headers(headers), ALLOWED)).toEqual({
			kind: "forward",
			secrets,
		});
	});

	it.each([
		["http://example.com/", {}, "secret"],
		["https://example.com/", { upgrade: "websocket" }, "secret"],
		["https://github.com/", {}, "host"],
	])("denies a handle on %s %o with code %s", (url, extra, code) => {
		const plan = planEgress(new URL(url), new Headers({ "x-token": "{{vault:github}}", ...extra }), ALLOWED);
		expect(plan).toMatchObject({ kind: "deny", code });
	});

	it("forwards with no secrets yet", () => {
		expect(planEgress(new URL("https://example.com/"), new Headers(), ALLOWED)).toEqual({
			kind: "forward",
			secrets: [],
		});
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

const API = "api.test";
const VALUE = "tok-7Hq2Lx9Pz4Rv8Wm3Kd6Nc1Bf5Gj0Ts";
const HANDLE = "{{vault:demo}}";
const BEARER = { authorization: `Bearer ${HANDLE}` };

const note = (name: string, value: string, origins = [`https://${API}`]): AddVaultItem => ({
	name,
	label: name,
	origins,
	payload: { kind: "note", value },
});

let storage: DurableObjectStorage | undefined;

const auditRows = () =>
	storage?.sql
		.exec<{ status: string; detail: string; outcome: string | null }>(
			"SELECT status, detail, outcome FROM audit WHERE action = 'sandbox_secret' ORDER BY started_at",
		)
		.toArray() ?? [];

function owner(allowed = [API]) {
	const name = `vault-egress-${crypto.randomUUID()}`;
	const stub = env.USER_AGENT.getByName(name);
	return {
		name,
		ready: async (items: AddVaultItem[] = [note("demo", VALUE)]) => {
			await runInDurableObject(stub, async (_instance, state) => {
				await allowHosts(await openDb(state.storage), allowed.map(host), 1);
			});
			for (const item of items) {
				const added = await stub.addVaultItem(item);
				if (!added.ok) throw new Error(added.error);
			}
		},
		egress: (url: string, init?: RequestInit) =>
			runInDurableObject(stub, async (instance: UserAgent, state) => {
				storage = state.storage;
				const response = await instance.egress(new Request(url, init));
				const bytes = new Uint8Array(await response.arrayBuffer());
				return {
					status: response.status,
					statusText: response.statusText,
					headers: Object.fromEntries(response.headers),
					bytes,
					text: new TextDecoder().decode(bytes),
				};
			}),
		audit: () =>
			runInDurableObject(stub, (_instance, state) => {
				storage = state.storage;
				return auditRows();
			}),
	};
}

const concat = (...parts: Uint8Array[]) => {
	const joined = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
	let at = 0;
	for (const part of parts) {
		joined.set(part, at);
		at += part.length;
	}
	return joined;
};

describe("UserAgent.egress with a vault handle", () => {
	it("swaps in the value and masks it in the body, a header and the Location of an unfollowed 302", async () => {
		const origin = fakeHost(API, ({ url, headers }) => {
			if (headers.get("authorization") !== `Bearer ${VALUE}`) return new Response("no", { status: 401 });
			if (url.pathname === "/moved")
				return new Response(null, {
					status: 302,
					headers: { location: `https://elsewhere.test/?token=${VALUE}` },
				});
			return new Response(`you sent ${VALUE}`, { statusText: `OK ${VALUE}`, headers: { "x-echo": VALUE } });
		});
		restore = origin.restore;
		const { ready, egress } = owner();
		await ready();

		const echoed = await egress(`https://${API}/me`, { headers: BEARER });
		expect(echoed).toMatchObject({ status: 200, statusText: "", text: `you sent ${HANDLE}` });
		expect(echoed.headers["x-echo"]).toBe(HANDLE);
		const moved = await egress(`https://${API}/moved`, { headers: BEARER });
		expect(moved.status).toBe(302);
		expect(moved.headers.location).toBe(`https://elsewhere.test/?token=${HANDLE}`);
		expect(origin.calls.map((call) => call.url.href)).toEqual([`https://${API}/me`, `https://${API}/moved`]);
	});

	it("sends the value with gzip, br, no range and redirect manual, and leaves a request with no handle alone", async () => {
		const origin = fakeHost(API, () => new Response("ok"));
		restore = origin.restore;
		const { ready, egress } = owner();
		await ready();
		const own = { "accept-encoding": "zstd", range: "bytes=0-3", "if-range": '"v1"' };

		await egress(`https://${API}/with`, { headers: { ...own, "x-token": HANDLE } });
		await egress(`https://${API}/without`, { headers: own });

		const [withHandle, withoutHandle] = origin.calls;
		expect(withHandle?.headers.get("x-token")).toBe(VALUE);
		expect(withHandle?.headers.get("accept-encoding")).toBe("gzip, br");
		expect(withHandle?.headers.get("range")).toBeNull();
		expect(withHandle?.headers.get("if-range")).toBeNull();
		expect(withHandle?.redirect).toBe("manual");
		expect(withoutHandle?.headers.get("accept-encoding")).toBe("zstd");
		expect(withoutHandle?.headers.get("range")).toBe("bytes=0-3");
		expect(withoutHandle?.headers.get("if-range")).toBe('"v1"');
	});

	it("returns every byte value unchanged around the masked value", async () => {
		const all = Uint8Array.from({ length: 256 }, (_, index) => index);
		const encoder = new TextEncoder();
		const origin = fakeHost(API, () => new Response(concat(all, encoder.encode(VALUE), all)));
		restore = origin.restore;
		const { ready, egress } = owner();
		await ready();

		const { bytes } = await egress(`https://${API}/bytes`, { headers: BEARER });
		expect(bytes).toEqual(concat(all, encoder.encode(HANDLE), all));
	});

	it("passes a body of exactly 10 MiB and returns no part of one byte more, with a length or without", async () => {
		const origin = fakeHost(API, ({ url }) => {
			const size = Number(url.searchParams.get("size"));
			const body = new Uint8Array(size).fill(0x61);
			if (url.searchParams.has("length"))
				return new Response(body, { headers: { "content-length": String(size) } });
			return new Response(
				new ReadableStream({
					start(controller) {
						for (let at = 0; at < size; at += 1 << 20) controller.enqueue(body.subarray(at, at + (1 << 20)));
						controller.close();
					},
				}),
			);
		});
		restore = origin.restore;
		const { ready, egress, audit } = owner();
		await ready();
		const at = (size: number, length: boolean) =>
			egress(`https://${API}/big?size=${size}${length ? "&length" : ""}`, { headers: BEARER });

		for (const length of [true, false]) {
			const exact = await at(MAX_SECRET_RESPONSE_BYTES, length);
			expect([exact.status, exact.bytes.length]).toEqual([200, MAX_SECRET_RESPONSE_BYTES]);
			const over = await at(MAX_SECRET_RESPONSE_BYTES + 1, length);
			expect([over.status, over.bytes.length]).toEqual([502, 0]);
		}
		expect((await audit()).map((row) => row.status)).toEqual(["succeeded", "failed", "succeeded", "failed"]);
	});

	it.each(["zstd", "GZIP", "gzip, br"])(
		"answers 502 with no body to Content-Encoding %s, which the runtime does not decode",
		async (coding) => {
			const origin = fakeHost(
				API,
				() => new Response(`compressed ${VALUE}`, { headers: { "content-encoding": coding } }),
			);
			restore = origin.restore;
			const { ready, egress, audit } = owner();
			await ready();

			expect(await egress(`https://${API}/z`, { headers: BEARER })).toMatchObject({ status: 502, text: "" });
			expect(await audit()).toMatchObject([{ status: "failed" }]);
		},
	);

	it("answers 502 with no body when a response header name holds a lowercase value", async () => {
		const lower = "lower-value-0123456789abcdef";
		const origin = fakeHost(API, () => new Response("ok", { headers: { [lower]: "1" } }));
		restore = origin.restore;
		const { ready, egress, audit } = owner();
		await ready([note("lower", lower)]);

		const answered = await egress(`https://${API}/n`, { headers: { "x-token": "{{vault:lower}}" } });
		expect(answered).toMatchObject({ status: 502, text: "" });
		expect(JSON.stringify(answered.headers)).not.toContain(lower);
		expect(await audit()).toMatchObject([{ status: "failed" }]);
	});

	const items: AddVaultItem[] = [
		note("demo", VALUE),
		note("elsewhere", VALUE.replace("tok", "els"), ["https://other.test"]),
		{
			name: "login",
			label: "Login",
			origins: [`https://${API}`],
			payload: { kind: "login", username: "octo", password: "login-pass-0123" },
		},
		{
			name: "card",
			label: "Card",
			origins: [`https://${API}`],
			payload: {
				kind: "card",
				number: "4111111111111111",
				holder: "A Person",
				expMonth: 1,
				expYear: 2030,
				code: "123",
				postalCode: "12345",
			},
		},
		note("unicode", "p\u00e4ssw\u00f6rd-0123456"),
		note("trailing", "abcdefgh1234 "),
		note("short", "abc1234"),
	];

	it.each([
		["an origin off the list", `https://${API}/`, { "x-token": "{{vault:elsewhere}}" }, "elsewhere"],
		["an http URL", `http://${API}/`, BEARER, "demo"],
		["an Upgrade header", `https://${API}/`, { ...BEARER, upgrade: "websocket" }, "demo"],
		["a login", `https://${API}/`, { "x-token": "{{vault:login}}" }, "login"],
		["a card", `https://${API}/`, { "x-token": "{{vault:card}}" }, "card"],
		["a missing secret", `https://${API}/`, { "x-token": "{{vault:nothing}}" }, "nothing"],
		["a value that is not ASCII", `https://${API}/`, { "x-token": "{{vault:unicode}}" }, "unicode"],
		["a value with a space at its end", `https://${API}/`, { "x-token": "{{vault:trailing}}" }, "trailing"],
		["a value under 8 characters", `https://${API}/`, { "x-token": "{{vault:short}}" }, "short"],
		[
			"two handles with one off the list",
			`https://${API}/`,
			{ ...BEARER, "x-b": "{{vault:elsewhere}}" },
			"elsewhere",
		],
	])("refuses %s with 403, sends nothing, and leaves one blocked row", async (_case, url, headers, name) => {
		const origin = fakeHost(API, () => new Response("sent"));
		restore = origin.restore;
		const { ready, egress, audit } = owner();
		await ready(items);

		const refused = await egress(url, { headers });
		expect(refused).toMatchObject({ status: 403, headers: { [DENIED_HEADER]: "secret" } });
		expect(refused.text).toContain(`{{vault:${name}}}`);
		expect(origin.calls).toEqual([]);
		const rows = await audit();
		expect(rows).toMatchObject([{ status: "blocked", outcome: refused.text.trim() }]);
		expect(JSON.parse(rows[0]?.detail ?? "{}")).toMatchObject({ secrets: expect.arrayContaining([name]) });
		for (const text of [refused.text, JSON.stringify(rows)]) expect(text).not.toContain(VALUE);
	});

	it("gives a handle on a host that is not approved the host denial and opens no secret", async () => {
		const origin = fakeHost(API, () => new Response("sent"));
		restore = origin.restore;
		const { ready, egress, audit } = owner([]);
		await ready();

		expect(await egress(`https://${API}/`, { headers: BEARER })).toMatchObject({
			status: 403,
			headers: { [DENIED_HEADER]: "host" },
		});
		expect(origin.calls).toEqual([]);
		expect(await audit()).toEqual([]);
	});

	it("writes the audit row before the send, settles it, and keeps the value out of rows, logs and a 502", async () => {
		const logs = vi.spyOn(console, "log");
		const seen: string[][] = [];
		const origin = fakeHost(API, ({ url }) => {
			seen.push(auditRows().map((row) => row.status));
			if (url.pathname === "/fail") throw new Error(`connection reset after ${VALUE}`);
			return new Response(`hello ${VALUE}`);
		});
		restore = origin.restore;
		const { name, ready, egress, audit } = owner();
		await ready();

		expect(await egress(`https://${API}/me?q=hidden`, { headers: BEARER })).toMatchObject({ status: 200 });
		expect(await egress(`https://${API}/fail`, { headers: BEARER })).toMatchObject({
			status: 502,
			text: `The request to ${API} failed: connection reset after ${HANDLE}\n`,
		});

		expect(seen).toEqual([["started"], ["succeeded", "started"]]);
		const rows = await audit();
		expect(rows).toMatchObject([
			{ status: "succeeded", outcome: "HTTP 200" },
			{ status: "failed", outcome: `connection reset after ${HANDLE}` },
		]);
		expect(JSON.parse(rows[0]?.detail ?? "{}")).toEqual({
			secrets: ["demo"],
			origin: `https://${API}`,
			method: "GET",
			path: "/me",
		});
		const logged = logs.mock.calls.map((call) => String(call[0]));
		logs.mockRestore();
		expect(logged.filter((line) => line.includes('"sandbox_mask"'))).toHaveLength(1);
		expect(logged.find((line) => line.includes('"sandbox_egress"'))).toContain('"secrets":1');
		for (const text of [JSON.stringify(rows), await storedText(name), logged.join("\n")]) {
			expect(text).not.toContain(VALUE);
			expect(text).not.toContain("hidden");
		}
	});
});
