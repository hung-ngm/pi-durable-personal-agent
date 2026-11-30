import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../../src/agent/core/db";
import { allowHosts, parseHost } from "../../src/agent/domains/sandbox/hosts";
import { fakeHost } from "../support/hosts";

const ORIGIN = "origin.test";
const started: string[] = [];
let restore: (() => void) | undefined;

function sandbox() {
	const name = `egress-${crypto.randomUUID()}`;
	started.push(name);
	const stub = () => env.USER_SANDBOX.getByName(name);
	return {
		stub,
		run: async (command: string, timeoutSeconds = 30) =>
			(await stub().exec({ command, timeoutSeconds, background: false })).output,
		allow: (host: string) =>
			runInDurableObject(env.USER_AGENT.getByName(name), async (_instance, state) => {
				const parsed = parseHost(host);
				if (!parsed.ok) throw new Error(parsed.error);
				await allowHosts(await openDb(state.storage), [parsed.host], Date.now());
			}),
	};
}

function origin() {
	const host = fakeHost(ORIGIN, ({ url }) =>
		url.pathname.endsWith("/info/refs")
			? new Response("no such repository\n", { status: 404 })
			: new Response(`hello from ${url.pathname}\n`, { headers: { "x-sandbox-denied": "forged" } }),
	);
	restore = host.restore;
	return host;
}

const status = (url: string) => `curl -s -o /dev/null -w '%{http_code}' ${url}`;

afterEach(async () => {
	restore?.();
	restore = undefined;
	await Promise.all(started.splice(0).map((name) => env.USER_SANDBOX.getByName(name).stop()));
});

describe("sandbox egress", () => {
	it("answers 403 for a host that is not approved, naming the host and the tool", async () => {
		const { run } = sandbox();
		const host = origin();

		expect(await run(status(`https://${ORIGIN}/`))).toBe("403");
		const body = await run(`curl -s -D - https://${ORIGIN}/`);
		expect(body).toContain("x-sandbox-denied: host");
		expect(body).toContain(`${ORIGIN} is not an approved host`);
		expect(body).toContain("sandbox_allow_host");
		expect(host.calls).toEqual([]);
	});

	it("lets curl, Node, Python and git reach an approved host with no TLS error", async () => {
		const { run, allow } = sandbox();
		const host = origin();
		await run("true");
		await allow(ORIGIN);

		expect(await run(`curl -sS -D - https://${ORIGIN}/curl`)).toMatch(
			/^HTTP\/1\.1 200[\s\S]*hello from \/curl/,
		);
		expect(await run(`curl -sS -D - https://${ORIGIN}/`)).not.toContain("x-sandbox-denied");
		expect(
			await run(`node -e "fetch('https://${ORIGIN}/node').then((r) => r.text()).then(console.log)"`),
		).toBe("hello from /node\n\n");
		expect(
			await run(
				`python3 -c "import urllib.request; print(urllib.request.urlopen('https://${ORIGIN}/python').read().decode())"`,
			),
		).toBe("hello from /python\n\n");
		const git = await run(`git ls-remote https://${ORIGIN}/repo.git 2>&1; echo "exit $?"`);
		expect(git).not.toMatch(/certificate|SSL|TLS/i);
		expect(git).toContain("exit 128");
		expect(host.calls.map((call) => call.url.pathname)).toEqual([
			"/curl",
			"/",
			"/node",
			"/python",
			"/repo.git/info/refs",
		]);
	});

	it("still trusts the egress CA after a command runs update-ca-certificates", async () => {
		const { run, allow } = sandbox();
		origin();
		await run("true");
		await allow(ORIGIN);

		await run("update-ca-certificates >/dev/null 2>&1", 60);
		expect(await run(status(`https://${ORIGIN}/after-update`))).toBe("200");
	}, 90_000);

	it("refuses an IP address and passes no byte over raw TCP", async () => {
		const { run } = sandbox();
		expect(await run(status("http://1.1.1.1/"))).toBe("403");
		const raw = await run("timeout 6 bash -c 'exec 3<>/dev/tcp/140.82.112.3/22; head -c 30 <&3' | wc -c");
		expect(raw).toBe("0\n");
	});

	it("keeps the intercepts after an abort, and a save and a restore still work", async () => {
		const { stub, run, allow } = sandbox();
		origin();
		await run("echo kept >a.txt");
		await allow(ORIGIN);
		await expect(runInDurableObject(stub(), (_instance, state) => state.abort("test"))).rejects.toThrow();

		expect(await run(`curl -sS https://${ORIGIN}/after`)).toBe("hello from /after\n");
		expect(await run(status("https://unlisted.test/"))).toBe("403");
		const stopped = await stub().stop();
		expect(stopped.error).toBeNull();
		expect(stopped.savedBytes).toBeGreaterThan(0);
		expect(await run("cat a.txt")).toBe("kept\n");
		expect(await run(`curl -sS https://${ORIGIN}/restored`)).toBe("hello from /restored\n");
	});

	it("registers the intercepts on the next call when a container started with none and no marker", async () => {
		const { stub, run } = sandbox();
		await runInDurableObject(stub(), (_instance, state) => {
			const image = state.container?.images.sandbox;
			if (state.container === undefined || image === undefined) throw new Error("no container image");
			state.container.start({ image, instance: "basic", enableInternet: false });
		});

		expect(await run(status("https://unlisted.test/"))).toBe("403");
	});
});
