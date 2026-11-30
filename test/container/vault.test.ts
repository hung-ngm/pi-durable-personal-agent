import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../../src/agent/core/db";
import { allowHosts, parseHost } from "../../src/agent/domains/sandbox/hosts";
import { fakeHost } from "../support/hosts";

const ORIGIN = "origin.test";
const VALUE = `sbx-${crypto.randomUUID().replaceAll("-", "")}`;
const started: string[] = [];
let restore: (() => void) | undefined;

afterEach(async () => {
	restore?.();
	restore = undefined;
	await Promise.all(started.splice(0).map((name) => env.USER_SANDBOX.getByName(name).stop()));
});

describe("sandbox vault header swap", () => {
	it("sends the value for a handle in a header, and the value never reaches the sandbox", async () => {
		const name = `vault-${crypto.randomUUID()}`;
		started.push(name);
		const sandbox = env.USER_SANDBOX.getByName(name);
		const agent = env.USER_AGENT.getByName(name);
		const host = fakeHost(ORIGIN, ({ headers, text }) =>
			headers.get("authorization") === `Bearer ${VALUE}`
				? Response.json({ authorization: headers.get("authorization"), body: text })
				: new Response("unauthorized\n", { status: 401 }),
		);
		restore = host.restore;
		await runInDurableObject(agent, async (_instance, state) => {
			const parsed = parseHost(ORIGIN);
			if (!parsed.ok) throw new Error(parsed.error);
			await allowHosts(await openDb(state.storage), [parsed.host], Date.now());
		});
		const added = await agent.addVaultItem({
			name: "demo",
			label: "Demo",
			origins: [`https://${ORIGIN}`],
			payload: { kind: "note", value: VALUE },
		});
		expect(added.ok).toBe(true);
		const run = async (command: string) =>
			(await sandbox.exec({ command, timeoutSeconds: 30, background: false })).output;

		expect(
			await run(
				`curl -sS -d 'x=1' -H "Authorization: Bearer {{vault:demo}}" https://${ORIGIN}/echo -o /workspace/out.json -w '%{http_code}'`,
			),
		).toBe("200");
		const read = await sandbox.read("/workspace/out.json");
		expect(read.ok && JSON.parse(read.text)).toEqual({ authorization: "Bearer {{vault:demo}}", body: "x=1" });
		expect(await run(`grep -rlF '${VALUE}' /workspace /tmp 2>/dev/null | wc -l`)).toBe("0\n");
		expect(host.calls.map((call) => [call.method, call.text])).toEqual([["POST", "x=1"]]);
	});
});
