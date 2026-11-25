import { createServer } from "node:net";

const CONFIG = new URL("./wrangler.spike.jsonc", import.meta.url).pathname;
const ROOT = new URL("../../", import.meta.url).pathname;

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			server.close(() => (typeof address === "object" && address ? resolve(address.port) : reject()));
		});
	});
}

export async function withSpikeWorker<T>(run: (base: string) => Promise<T>): Promise<T> {
	const port = await freePort();
	const dev = Bun.spawn(
		["bunx", "wrangler", "dev", "-c", CONFIG, "--port", String(port), "--env-file", `${ROOT}.dev.vars`],
		{ cwd: ROOT, stdout: "pipe", stderr: "pipe" },
	);
	let log = "";
	const ready = (async () => {
		const decoder = new TextDecoder();
		for await (const chunk of dev.stdout) {
			log += decoder.decode(chunk);
			if (log.includes("Ready on")) return;
		}
		throw new Error(`wrangler dev exited before ready:\n${log}`);
	})();
	const timeout = new Promise<never>((_, reject) =>
		setTimeout(() => reject(new Error(`wrangler dev not ready after 180 s:\n${log}`)), 180_000),
	);
	try {
		await Promise.race([ready, timeout]);
		return await run(`http://127.0.0.1:${port}`);
	} finally {
		dev.kill();
		await dev.exited;
	}
}

export async function getJson<T>(url: string): Promise<T> {
	const response = await fetch(url);
	const body = await response.json();
	if (!response.ok) throw new Error(`${url} -> ${response.status} ${JSON.stringify(body)}`);
	return body as T;
}
