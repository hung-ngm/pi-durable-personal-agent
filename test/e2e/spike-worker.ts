import { DurableObject } from "cloudflare:workers";
import Kernel from "@onkernel/sdk";
import type { Sandbox } from "../../src/sandbox/sandbox-do";

export { Sandbox } from "../../src/sandbox/sandbox-do";

type SpikeEnv = {
	KERNEL_API_KEY: string;
	SPIKE_AGENT: DurableObjectNamespace<SpikeAgent>;
	SANDBOX: DurableObjectNamespace<Sandbox>;
};

export type Transport = "fetch-upgrade" | "websocket-ctor";

export type KernelSpikeResult = {
	transport: Transport;
	cdpTitle: string;
	playwrightTitle: unknown;
	ms: {
		create: number;
		cdpOpen: number;
		cdpFirstResponse: number;
		cdpTitle: number;
		playwright: number;
		delete: number;
	};
};

export type SandboxSpikeResult = {
	cold: { stdout: string; exitCode: number; ms: number };
	warm: { stdout: string; exitCode: number; ms: number };
};

const PAGE = "https://example.com";

async function openSocket(cdpWsUrl: string, transport: Transport): Promise<WebSocket> {
	if (transport === "websocket-ctor") {
		const ws = new WebSocket(cdpWsUrl);
		await new Promise<void>((resolve, reject) => {
			ws.addEventListener("open", () => resolve(), { once: true });
			ws.addEventListener("error", () => reject(new Error("WebSocket constructor failed to open")), {
				once: true,
			});
		});
		return ws;
	}
	const url = new URL(cdpWsUrl);
	url.protocol = url.protocol === "wss:" ? "https:" : "http:";
	const response = await fetch(url, { headers: { Upgrade: "websocket" } });
	const ws = response.webSocket;
	if (!ws) throw new Error(`CDP upgrade refused: HTTP ${response.status} ${await response.text()}`);
	ws.accept();
	return ws;
}

function cdpClient(ws: WebSocket) {
	let nextId = 1;
	const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
	ws.addEventListener("message", (event) => {
		const message = JSON.parse(String(event.data)) as {
			id?: number;
			result?: unknown;
			error?: { message: string };
		};
		if (message.id === undefined) return;
		const waiter = pending.get(message.id);
		if (!waiter) return;
		pending.delete(message.id);
		if (message.error) waiter.reject(new Error(message.error.message));
		else waiter.resolve(message.result);
	});
	return <T>(method: string, params: object = {}, sessionId?: string): Promise<T> => {
		const id = nextId++;
		ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
		return new Promise<T>((resolve, reject) => {
			pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
		});
	};
}

async function timed<T>(run: () => Promise<T>): Promise<[T, number]> {
	const start = performance.now();
	const value = await run();
	return [value, Math.round(performance.now() - start)];
}

export class SpikeAgent extends DurableObject<SpikeEnv> {
	async kernel(transport: Transport): Promise<KernelSpikeResult> {
		const kernel = new Kernel({ apiKey: this.env.KERNEL_API_KEY, maxRetries: 0 });
		const [browser, create] = await timed(() =>
			kernel.browsers.create({ headless: true, timeout_seconds: 120 }),
		);
		try {
			const [ws, cdpOpen] = await timed(() => openSocket(browser.cdp_ws_url, transport));
			const send = cdpClient(ws);
			const [, cdpFirstResponse] = await timed(() => send("Browser.getVersion"));
			const [cdpTitle, cdpTitleMs] = await timed(async () => {
				const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url: PAGE });
				const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", {
					targetId,
					flatten: true,
				});
				const evaluated = await send<{ result: { value: string } }>(
					"Runtime.evaluate",
					{
						expression:
							"new Promise(r => document.readyState === 'complete' ? r(document.title) : addEventListener('load', () => r(document.title)))",
						awaitPromise: true,
						returnByValue: true,
					},
					sessionId,
				);
				return evaluated.result.value;
			});
			ws.close();
			const [executed, playwright] = await timed(() =>
				kernel.browsers.playwright.execute(browser.session_id, {
					code: `await page.goto(${JSON.stringify(PAGE)}); return await page.title();`,
					timeout_sec: 30,
				}),
			);
			const playwrightTitle = executed.success ? executed.result : `error: ${executed.error}`;
			const [, deleteMs] = await timed(() => kernel.browsers.deleteByID(browser.session_id));
			return {
				transport,
				cdpTitle,
				playwrightTitle,
				ms: { create, cdpOpen, cdpFirstResponse, cdpTitle: cdpTitleMs, playwright, delete: deleteMs },
			};
		} catch (error) {
			await kernel.browsers.deleteByID(browser.session_id).catch(() => {});
			throw error;
		}
	}

	async sandboxEcho(name: string): Promise<SandboxSpikeResult> {
		const sandbox = this.env.SANDBOX.getByName(name);
		const [cold, coldMs] = await timed(() => sandbox.exec(["echo", "ok"]));
		const [warm, warmMs] = await timed(() => sandbox.exec(["echo", "ok"]));
		return {
			cold: { stdout: cold.stdout, exitCode: cold.exitCode, ms: coldMs },
			warm: { stdout: warm.stdout, exitCode: warm.exitCode, ms: warmMs },
		};
	}
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		const agent = env.SPIKE_AGENT.getByName("spike");
		try {
			if (url.pathname === "/spike/kernel") {
				const transport = (url.searchParams.get("transport") ?? "fetch-upgrade") as Transport;
				return Response.json(await agent.kernel(transport));
			}
			if (url.pathname === "/spike/sandbox") {
				return Response.json(await agent.sandboxEcho(url.searchParams.get("name") ?? crypto.randomUUID()));
			}
		} catch (error) {
			return Response.json({ error: String(error) }, { status: 500 });
		}
		return new Response("Not found", { status: 404 });
	},
} satisfies ExportedHandler<SpikeEnv>;
