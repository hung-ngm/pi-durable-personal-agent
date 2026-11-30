import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import type { Session } from "../../src/container/protocol";
import { TEST_BINDINGS } from "../bindings";
import { eventually } from "../support/wait";

const started: string[] = [];

function sandbox() {
	const name = `commands-${crypto.randomUUID()}`;
	started.push(name);
	const stub = env.USER_SANDBOX.getByName(name);
	return {
		stub,
		run: (command: string, timeoutSeconds = 60, background = false) =>
			stub.exec({ command, timeoutSeconds, background }),
	};
}

function sessionOf(result: { ok: true; session: Session } | { ok: false; error: string }): Session {
	if (!result.ok) throw new Error(result.error);
	return result.session;
}

afterEach(async () => {
	await Promise.all(started.splice(0).map((name) => env.USER_SANDBOX.getByName(name).stop()));
});

describe("sandbox commands", () => {
	it("returns a command's output and exit code", async () => {
		const { run } = sandbox();
		expect(await run("echo hi; exit 3")).toMatchObject({ exitCode: 3, output: "hi\n", cutBytes: 0 });
	});

	it("ends a command at its time limit with exit 124", async () => {
		const { run } = sandbox();
		await run("true");
		const begin = Date.now();
		const result = await run("sleep 30", 3);
		const elapsed = Date.now() - begin;
		expect(result.exitCode).toBe(124);
		expect(elapsed).toBeGreaterThanOrEqual(2_900);
		expect(elapsed).toBeLessThan(6_000);
	});

	it("keeps the first 3,000 and last 9,000 characters of a huge output and counts the cut bytes", async () => {
		const { run } = sandbox();
		const result = await run("yes | head -c 300000000", 120);
		expect(result.exitCode).toBe(0);
		expect(result.cutBytes).toBe(299_988_000);
		expect(result.output).toBe(`${"y\n".repeat(1_500)}\n[299988000 bytes cut]\n${"y\n".repeat(4_500)}`);
	});

	it("gives a command no value of a Worker binding", async () => {
		const { run } = sandbox();
		const { output } = await run("env; tr '\\0' '\\n' </proc/1/environ");
		expect(output).toContain("HOME=/root");
		for (const value of Object.values(TEST_BINDINGS)) expect(output).not.toContain(value);
	});

	it("returns at once from a background command that keeps running", async () => {
		const { stub, run } = sandbox();
		await run("true");
		const begin = Date.now();
		const result = await run("sleep 2; echo done >/workspace/bg.txt", 1, true);
		expect(Date.now() - begin).toBeLessThan(1_000);
		expect(result.exitCode).toBe(0);
		expect(result.output).toMatch(/^pid \d+, log \/tmp\/sandbox\/[0-9a-f-]+\.log$/);
		expect(await stub.read("bg.txt")).toMatchObject({ ok: false });
		const read = await eventually(async () => {
			const file = await stub.read("bg.txt");
			return file.ok && file;
		}, 15_000);
		expect(read.text).toBe("done\n");
	});

	it("returns at once from a foreground command that leaves a child holding its output", async () => {
		const { run } = sandbox();
		await run("true");
		const begin = Date.now();
		const result = await run("sleep 30 & echo started", 60);
		expect(Date.now() - begin).toBeLessThan(5_000);
		expect(result).toMatchObject({ exitCode: 0, output: "started\n", cutBytes: 0 });
		expect((await run("echo next")).output).toBe("next\n");
	});

	it("leaves no defunct process after a command that ignored its time limit", async () => {
		const { run } = sandbox();
		expect((await run('trap "" TERM; sleep 60', 1)).exitCode).toBe(137);
		const states = await eventually(async () => {
			const { output } = await run("ps -eo stat=");
			return !/^\s*Z/m.test(output) && output;
		}, 5_000);
		expect(states).not.toMatch(/^\s*Z/m);
	});

	it("writes and reads files and keeps one session until a stop", async () => {
		const { stub, run } = sandbox();
		expect(await stub.status()).toEqual({ session: null, savedAt: null });
		const first = sessionOf(await stub.write("notes/a.txt", "hello\n"));
		expect(await stub.read("notes/a.txt")).toEqual({
			ok: true,
			session: first,
			text: "hello\n",
			cutBytes: 0,
		});
		expect(await stub.read("/workspace/notes/a.txt")).toMatchObject({ ok: true, text: "hello\n" });
		expect(await stub.read("missing.txt")).toMatchObject({ ok: false });
		expect(await stub.read("notes")).toEqual({ ok: false, error: "notes is a directory, not a file." });
		await run("head -c 5000000 /dev/zero | tr '\\0' 'x' >big.txt");
		expect(await stub.read("big.txt")).toEqual({
			ok: true,
			session: first,
			text: "x".repeat(12_000),
			cutBytes: 4_988_000,
		});
		expect((await run("cat notes/a.txt")).session).toEqual(first);
		expect(await stub.status()).toEqual({ session: first, savedAt: null });

		expect(await stub.stop()).toEqual({ savedBytes: expect.any(Number), error: null });
		expect(await stub.status()).toEqual({ session: null, savedAt: expect.any(Number) });
		expect((await run("true")).session.id).not.toBe(first.id);
	});

	it("finishes the start again when the session marker is gone, in the same container", async () => {
		const { run } = sandbox();
		const before = await run("echo kept >/tmp/kept.txt");
		await run("rm /run/sandbox/session");
		const after = await run("cat /tmp/kept.txt");
		expect(after.session.id).not.toBe(before.session.id);
		expect(after.output).toBe("kept\n");
	});
});
