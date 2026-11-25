import { evictDurableObject, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { applyImmutable } from "@earendil-works/chord/delta";
import type { ConversationView, EntryRecord, LiveState } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import type { ServerFrame } from "../src/channels/web-socket";
import { OWNER_TOKEN } from "./owner-token";
import type { UserAgent } from "./worker";

const owner = () => env.USER_AGENT.getByName("owner");

async function script(responses: string[]): Promise<void> {
	await runInDurableObject(owner(), (instance: UserAgent) => instance.script(responses));
}

/** A browser tab: one socket, the view it has rebuilt from frames, and the first frame it got. */
class Tab {
	view: ConversationView | undefined;
	first: ServerFrame | undefined;
	readonly #changed = new Set<() => void>();

	private constructor(readonly socket: WebSocket) {
		socket.addEventListener("message", (event) => {
			const frame = JSON.parse(event.data as string) as ServerFrame;
			this.first ??= frame;
			this.view = frame.type === "view" ? frame.view : applyImmutable(this.view, frame.ops);
			for (const notify of this.#changed) notify();
		});
		socket.accept();
	}

	static async open(): Promise<Tab> {
		const response = await SELF.fetch("https://agent.test/api/chat", {
			headers: { Upgrade: "websocket", Cookie: `dev_owner=${OWNER_TOKEN}` },
		});
		if (response.webSocket === null) throw new Error(`No socket: ${response.status}`);
		return new Tab(response.webSocket);
	}

	send(id: string, text: string): void {
		this.socket.send(JSON.stringify({ type: "send", id, text }));
	}

	until(check: (view: ConversationView) => boolean, ms = 10_000): Promise<ConversationView> {
		return new Promise((resolve, reject) => {
			const done = () => {
				if (this.view === undefined || !check(this.view)) return;
				this.#changed.delete(done);
				clearTimeout(timer);
				resolve(this.view);
			};
			const timer = setTimeout(() => {
				this.#changed.delete(done);
				reject(new Error(`Timed out; view: ${JSON.stringify(this.view?.entries.map(text))}`));
			}, ms);
			this.#changed.add(done);
			done();
		});
	}

	close(): void {
		this.socket.close();
	}
}

function text(entry: EntryRecord): string {
	return (entry.model ?? [])
		.filter((message) => message.role === "user" || message.role === "assistant")
		.map((message) =>
			typeof message.content === "string"
				? message.content
				: message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""),
		)
		.join("");
}

const live = (view: ConversationView) => view.docs["pi.live"] as LiveState | undefined;
const texts = (view: ConversationView) => view.entries.map(text).filter((line) => line !== "");

describe("web chat", () => {
	it("rejects a socket without the owner cookie", async () => {
		const response = await SELF.fetch("https://agent.test/api/chat", { headers: { Upgrade: "websocket" } });
		expect(response.status).toBe(401);
	});

	it("streams an answer to a message", async () => {
		await script(["hello from the agent"]);
		const tab = await Tab.open();
		tab.send("stream-1", "say hi");
		const view = await tab.until((view) => texts(view).includes("hello from the agent"));
		expect(texts(view).slice(-2)).toEqual(["say hi", "hello from the agent"]);
		tab.close();
	});

	it("turns the same message delivered twice into one submission", async () => {
		await script(["first answer", "second answer", "third answer"]);
		const tab = await Tab.open();
		tab.send("dup-1", "only once");
		tab.send("dup-1", "only once");
		tab.send("dup-2", "next");
		const view = await tab.until(
			(view) => texts(view).includes("second answer") && live(view)?.run === undefined,
		);
		expect(texts(view).slice(-4)).toEqual(["only once", "first answer", "next", "second answer"]);
		tab.close();
	});

	it("finishes a turn that an eviction cut off, from the alarm", async () => {
		await script(["hang", "recovered"]);
		const tab = await Tab.open();
		tab.send("evict-1", "survive this");
		await tab.until((view) => live(view)?.run !== undefined && texts(view).includes("survive this"));
		tab.close();

		await evictDurableObject(owner());
		const deadline = Date.now() + 15_000;
		let answered = false;
		while (!answered && Date.now() < deadline) {
			await runDurableObjectAlarm(owner());
			const check = await Tab.open();
			answered = texts(await check.until(() => true)).includes("recovered");
			check.close();
			if (!answered) await new Promise((resolve) => setTimeout(resolve, 250));
		}
		expect(answered).toBe(true);
	});

	it("sends a reconnecting socket the current conversation", async () => {
		await script(["still here"]);
		const tab = await Tab.open();
		tab.send("reconnect-1", "remember me");
		await tab.until((view) => texts(view).includes("still here"));
		tab.close();

		const again = await Tab.open();
		const view = await again.until(() => true);
		expect(again.first?.type).toBe("view");
		expect(texts(view)).toContain("remember me");
		expect(texts(view)).toContain("still here");
		again.close();
	});
});
