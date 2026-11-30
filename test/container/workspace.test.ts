import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import type { Saved } from "../../src/container/workspace";

const started: string[] = [];
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function sandbox() {
	const name = `workspace-${crypto.randomUUID()}`;
	started.push(name);
	const stub = env.USER_SANDBOX.getByName(name);
	const prefix = `sandbox/${name}/`;
	return {
		stub,
		run: (command: string, timeoutSeconds = 60, background = false) =>
			stub.exec({ command, timeoutSeconds, background }),
		stored: async () => (await env.FILES.list({ prefix })).objects.map((object) => object.key),
		keyOf: (saved: Saved) => `${prefix}${saved.last?.record.id}.tar.zst`,
		saved: () => runInDurableObject(stub, (_instance, state) => state.storage.kv.get<Saved>("saved") ?? null),
		edit: (change: (saved: Saved) => Saved) =>
			runInDurableObject(stub, (_instance, state) => {
				const saved = state.storage.kv.get<Saved>("saved");
				if (saved === undefined) throw new Error("nothing saved yet");
				state.storage.kv.put("saved", change(saved));
			}),
		alarm: () => runInDurableObject(stub, (_instance, state) => state.storage.getAlarm()),
		raw: (command: string) =>
			runInDurableObject(stub, async (_instance, state) => {
				if (state.container === undefined) throw new Error("no container");
				const child = await state.container.exec(["sh", "-c", command]);
				const { exitCode } = await child.output();
				if (exitCode !== 0) throw new Error(`${command} exited with ${exitCode}`);
			}),
	};
}

afterEach(async () => {
	await Promise.all(started.splice(0).map((name) => env.USER_SANDBOX.getByName(name).stop()));
});

describe("sandbox workspace", () => {
	it("keeps a file in /workspace through stop() and the next command", async () => {
		const { stub, run } = sandbox();
		const first = await run("mkdir -p notes && echo hello >notes/a.txt");

		const stopped = await stub.stop();
		expect(stopped.error).toBeNull();
		expect(stopped.savedBytes).toBeGreaterThan(0);
		expect(await stub.status()).toEqual({ session: null, savedAt: expect.any(Number) });

		const next = await run("cat notes/a.txt");
		expect(next.session.id).not.toBe(first.session.id);
		expect(next.output).toBe("hello\n");
	});

	it("restores over a /workspace that is not empty, and saves nothing while the marker is gone", async () => {
		const { stub, run, stored, keyOf, saved, edit } = sandbox();
		await run("echo A >a.txt");
		await stub.stop();
		const [firstKey] = await stored();
		expect((await run("cat a.txt")).output).toBe("A\n");

		await run('read -r id at </run/sandbox/session; echo "$id 0" >/run/sandbox/session');
		await edit((current) =>
			current.last === null ? current : { ...current, last: { ...current.last, at: 0 } },
		);
		const removed = await run("echo B >a.txt; echo x >b.txt; rm /run/sandbox/session");
		expect(removed.session.startedAt).toBe(0);
		expect(removed.saveError).toBeNull();

		const next = await run("cat a.txt; ls");
		expect(next.output).toBe("A\na.txt\n");
		expect(next.session.id).not.toBe(removed.session.id);
		const current = await saved();
		expect(current?.last?.at).toBe(0);
		expect(current && keyOf(current)).toBe(firstKey);
		expect(await stored()).toEqual([firstKey]);
	});

	it("saves and then stops the container on the idle alarm", async () => {
		const { stub, run, alarm } = sandbox();
		await run("echo idle >a.txt");
		expect(await alarm()).toEqual(expect.any(Number));

		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await stub.status()).toEqual({ session: null, savedAt: expect.any(Number) });
		expect((await run("cat a.txt")).output).toBe("idle\n");
	});

	it("does nothing on the alarm while a command runs, and status() leaves the alarm alone", async () => {
		const { stub, run, alarm } = sandbox();
		await run("true");
		const running = run("sleep 3");
		await pause(300);
		const before = await stub.status();
		expect(before.session).not.toBeNull();

		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await stub.status()).toEqual(before);
		expect((await running).exitCode).toBe(0);

		const set = await alarm();
		expect(set).toEqual(expect.any(Number));
		await stub.status();
		expect(await alarm()).toBe(set);
	});

	it("ends a running command on stop() within 10 s and keeps the file written before it", async () => {
		const { stub, run } = sandbox();
		await run("echo before >kept.txt");
		const sleeping = run("sleep 300", 600);
		await pause(1_000);

		const begin = Date.now();
		const stopped = await stub.stop();
		expect(Date.now() - begin).toBeLessThan(10_000);
		expect(stopped.savedBytes).toBeGreaterThan(0);
		expect((await sleeping).exitCode).toBe(143);
		expect((await run("cat kept.txt")).output).toBe("before\n");
	});

	it("keeps the container running when a save fails, and sets the alarm again", async () => {
		const { stub, run, alarm, raw } = sandbox();
		const { session } = await run("true");
		await raw("rm -rf /workspace && echo x >/workspace");

		const stopped = await stub.stop();
		expect(stopped.savedBytes).toBeNull();
		expect(stopped.error).toEqual(expect.any(String));
		expect(await stub.status()).toEqual({ session, savedAt: null });

		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await alarm()).toEqual(expect.any(Number));
		expect(await stub.status()).toEqual({ session, savedAt: null });

		await raw("rm /workspace && mkdir /workspace");
	});

	it("deletes the first save from R2 after the second", async () => {
		const { stub, run, stored, keyOf, saved } = sandbox();
		await run("echo one >a.txt");
		await stub.stop();
		const [firstKey] = await stored();

		await run("echo two >a.txt");
		await stub.stop();
		const current = await saved();
		expect(current?.stale).toEqual([]);
		const newestKey = current && keyOf(current);
		expect(newestKey).not.toBe(firstKey);
		expect(await stored()).toEqual([newestKey]);
	});
});
