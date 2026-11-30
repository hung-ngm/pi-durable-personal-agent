import { runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../../src/agent/core/db";
import { exposePort } from "../../src/agent/domains/sandbox/ports";
import { recordSession } from "../../src/agent/domains/sandbox/sessions";
import { TEST_BINDINGS } from "../bindings";

const DOMAIN = TEST_BINDINGS.PREVIEW_DOMAIN;
const started: string[] = [];
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const WEBSOCKET_SERVER = `const http = require("node:http");
const crypto = require("node:crypto");
const server = http.createServer((request, response) => response.end("plain"));
server.on("upgrade", (request, socket) => {
	const accept = crypto
		.createHash("sha1")
		.update(request.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
		.digest("base64");
	socket.write(
		"HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " +
			accept +
			"\\r\\n\\r\\n",
	);
	const text = Buffer.from("hello over a websocket");
	socket.write(Buffer.concat([Buffer.from([0x81, text.length]), text]));
});
server.listen(8001, "0.0.0.0");
`;
const SILENT_SERVER = `require("node:http").createServer(() => undefined).listen(8002, "0.0.0.0");`;

async function owner() {
	const id = `ports-${crypto.randomUUID()}`;
	started.push(id);
	await env.DB.prepare(
		'INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, 0, 0)',
	)
		.bind(id, "Owner", TEST_BINDINGS.OWNER_EMAIL)
		.run();
	const stub = env.USER_SANDBOX.getByName(id);
	return {
		stub,
		run: (command: string, background = false) => stub.exec({ command, timeoutSeconds: 30, background }),
		alarm: () => runInDurableObject(stub, (_instance, state) => state.storage.getAlarm()),
		share: async (port: number) => {
			const { session } = await stub.status();
			if (session === null) throw new Error("the sandbox is not running");
			const token = await runInDurableObject(env.USER_AGENT.getByName(id), async (_instance, state) => {
				const db = await openDb(state.storage);
				await recordSession(db, session, Date.now());
				return exposePort(db, session, port, Date.now());
			});
			return `https://${token}.${DOMAIN}/`;
		},
	};
}

async function listening(link: string): Promise<Response> {
	for (let attempt = 0; attempt < 50; attempt += 1) {
		const response = await SELF.fetch(link);
		if (response.status !== 502) return response;
		await response.body?.cancel();
		await pause(200);
	}
	throw new Error("the server never answered");
}

const python = (port: number) => `python3 -m http.server ${port} --bind 0.0.0.0 --directory /workspace`;

afterEach(async () => {
	await Promise.all(started.splice(0).map((id) => env.USER_SANDBOX.getByName(id).stop()));
	await env.DB.prepare('DELETE FROM "user"').run();
});

describe("sandbox previews", () => {
	it("serves a directory listing from a server on 0.0.0.0 through an https link", async () => {
		const { stub, run, share } = await owner();
		await stub.write("hello.txt", "hi");
		await run(python(8000), true);
		const response = await listening(await share(8000));

		expect(response.status).toBe(200);
		expect(response.headers.get("referrer-policy")).toBe("no-referrer");
		expect(await response.text()).toContain('<a href="hello.txt">hello.txt</a>');
	});

	it("passes a WebSocket upgrade through, and a message arrives", async () => {
		const { stub, run, share } = await owner();
		await stub.write("ws.js", WEBSOCKET_SERVER);
		await run("node ws.js", true);
		const link = await share(8001);
		expect(await (await listening(link)).text()).toBe("plain");

		const response = await SELF.fetch(link, {
			headers: {
				Upgrade: "websocket",
				Connection: "Upgrade",
				"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
				"Sec-WebSocket-Version": "13",
			},
		});
		expect(response.status).toBe(101);
		const socket = response.webSocket;
		if (socket === null) throw new Error("no WebSocket in the response");
		const message = new Promise<unknown>((resolve) =>
			socket.addEventListener("message", (event) => resolve(event.data), { once: true }),
		);
		socket.accept();
		expect(await message).toBe("hello over a websocket");
		socket.close();
	});

	it("answers 502 for a port with no listener", async () => {
		const { run, share } = await owner();
		await run("true");
		const response = await SELF.fetch(await share(8003));

		expect(response.status).toBe(502);
		expect(await response.text()).toBe(
			"Nothing answered on this port in the sandbox. Ask the agent to check that the server runs and listens on 0.0.0.0.\n",
		);
	});

	it("answers 503 after a stop without starting the container, and an old link never reaches a new session", async () => {
		const { stub, run, share } = await owner();
		await run(python(8000), true);
		const link = await share(8000);
		expect((await listening(link)).status).toBe(200);

		await stub.stop();
		const stopped = await SELF.fetch(link);
		expect(stopped.status).toBe(503);
		expect(await stopped.text()).toBe(
			"The sandbox behind this link has stopped. Ask the agent to start the server again and share a new link.\n",
		);
		expect((await stub.status()).session).toBeNull();

		await run(python(8000), true);
		await listening(await share(8000));
		const old = await SELF.fetch(link);
		expect([404, 503]).toContain(old.status);
		expect(await old.text()).not.toContain("Directory listing");
	});

	it("moves the idle alarm, and the alarm still stops the sandbox while a request hangs", async () => {
		const { stub, run, share, alarm } = await owner();
		await stub.write("silent.js", SILENT_SERVER);
		await run("node silent.js", true);
		await run(python(8000), true);
		const link = await share(8000);
		await listening(link);
		const before = await alarm();
		await pause(1_100);
		expect((await SELF.fetch(link)).status).toBe(200);
		expect(await alarm()).toBeGreaterThan(before ?? Number.POSITIVE_INFINITY);

		const hanging = SELF.fetch(await share(8002)).then(
			(response) => response.status,
			(error: unknown) => String(error),
		);
		await pause(500);
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect((await stub.status()).session).toBeNull();
		expect(await Promise.race([hanging, pause(15_000).then(() => "still open")])).not.toBe("still open");
	});
});
