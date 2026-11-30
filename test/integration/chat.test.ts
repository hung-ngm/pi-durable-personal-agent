import { evictDurableObject, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { applyImmutable } from "@earendil-works/chord/delta";
import type { ConversationView, EntryRecord, LiveState } from "@earendil-works/pi-durable";
import { beforeAll, describe, expect, it } from "vitest";
import type { ApprovalCard, ServerFrame } from "../../shared/contracts";
import { script as scriptFor } from "../support/agent";
import { ORIGIN, type Session, signIn } from "../support/auth";
import type { ScriptStep, UserAgent } from "../worker";

let session: Session;
beforeAll(async () => {
	session = await signIn();
});

const owner = () => env.USER_AGENT.getByName(session.userId);
const script = (responses: ScriptStep[]) => scriptFor(session.userId, responses);
const waitBudget = (ms: number) =>
	runInDurableObject(owner(), (instance: UserAgent) => instance.waitBudget(ms));

class Tab {
	view: ConversationView | undefined;
	approvals: ApprovalCard[] = [];
	readonly frames: ServerFrame[] = [];
	first: ServerFrame | undefined;
	readonly #changed = new Set<() => void>();
	readonly socket: WebSocket;

	private constructor(socket: WebSocket) {
		this.socket = socket;
		socket.addEventListener("message", (event) => {
			const frame = JSON.parse(event.data as string) as ServerFrame;
			this.first ??= frame;
			this.frames.push(frame);
			if (frame.type === "state") this.approvals = frame.approvals;
			else this.view = frame.type === "view" ? frame.view : applyImmutable(this.view, frame.ops);
			for (const notify of this.#changed) notify();
		});
		socket.accept();
	}

	static async open(): Promise<Tab> {
		const response = await SELF.fetch("https://agent.test/api/chat", {
			headers: { Upgrade: "websocket", Cookie: session.cookie, Origin: ORIGIN },
		});
		if (response.webSocket === null) throw new Error(`No socket: ${response.status}`);
		return new Tab(response.webSocket);
	}

	send(id: string, text: string): void {
		this.socket.send(JSON.stringify({ type: "send", id, text }));
	}

	decide(approvalId: string, allow: boolean): void {
		this.socket.send(JSON.stringify({ type: "decide", approvalId, allow }));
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
	it("rejects a socket without a session", async () => {
		const response = await SELF.fetch(`${ORIGIN}/api/chat`, {
			headers: { Upgrade: "websocket", Origin: ORIGIN },
		});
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
		await script([{ hangUntilAborted: true }, "recovered"]);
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

	it("holds the alarm open while a turn runs, and lets it end once the turn is done", async () => {
		const answer = "slowly ".repeat(300).trim();
		await script([answer]);
		await waitBudget(30_000);
		const tab = await Tab.open();
		tab.send("hold-1", "take your time");
		await tab.until((view) => live(view)?.run !== undefined);
		tab.close();

		expect(await runDurableObjectAlarm(owner())).toBe(true);
		const check = await Tab.open();
		const view = await check.until(() => true);
		check.close();
		await waitBudget(0);
		expect(live(view)?.run).toBeUndefined();
		expect(texts(view)).toContain(answer);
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

	it("boots and serves a new socket when a hibernated socket died before wakeup", async () => {
		await script(["past the dead socket"]);
		const hibernated = await Tab.open();
		await hibernated.until(() => true);
		const send = WebSocket.prototype.send;
		let dead = true;
		WebSocket.prototype.send = function (this: WebSocket, data: string) {
			if (dead && typeof data === "string" && data.startsWith('{"type":"view"')) {
				dead = false;
				throw new TypeError("Can't call WebSocket send() after close()");
			}
			return send.call(this, data);
		};
		try {
			await evictDurableObject(owner());
			const opened = await Promise.race([
				Tab.open(),
				new Promise<undefined>((resolve) => setTimeout(resolve, 5_000)),
			]);
			expect(opened).toBeDefined();
			const tab = opened as Tab;
			tab.send("dead-1", "still there?");
			const view = await tab.until((view) => texts(view).includes("past the dead socket"));
			expect(texts(view).slice(-2)).toEqual(["still there?", "past the dead socket"]);
			tab.close();
		} finally {
			WebSocket.prototype.send = send;
		}
	});

	it("resumes a hibernated socket after the last entry it was sent", async () => {
		await script(["before the nap"]);
		const tab = await Tab.open();
		tab.send("nap-1", "take a nap");
		const before = await tab.until(
			(view) => texts(view).includes("before the nap") && live(view)?.run === undefined,
		);
		const newest = before.entries.at(-1)?.id;
		await evictDurableObject(owner());

		const waker = await Tab.open();
		await waker.until(() => true);
		const resumed = await tab.until((view) => view !== before);
		expect(resumed.entries).toEqual([]);
		expect(resumed.before).toBe(newest);
		waker.close();
		tab.close();
	});

	it("shows an approval card, keeps a new message waiting, and runs the tool once after Approve", async () => {
		await script([
			{ tool: "dev_risky_echo", args: { text: "from the web" } },
			"Echoed it.",
			"Now I see you.",
		]);
		const tab = await Tab.open();
		tab.send("card-1", "echo from the web");
		await tab.until(() => tab.approvals.length === 1);
		expect(tab.approvals[0]).toMatchObject({ tool: "dev_risky_echo", arguments: '{"text":"from the web"}' });

		tab.send("card-2", "are you there?");
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(texts(tab.view as ConversationView)).not.toContain("Now I see you.");

		tab.decide(tab.approvals[0]?.id ?? "", true);
		const view = await tab.until((view) => texts(view).includes("Now I see you."));
		expect(tab.approvals).toEqual([]);
		expect(texts(view).slice(-3)).toEqual(["Echoed it.", "are you there?", "Now I see you."]);
		tab.close();
	});

	it("follows the view with one state frame, sends each change as a whole frame, and never repeats an unchanged one", async () => {
		await script([{ tool: "dev_risky_echo", args: { text: "state" } }, "Denied, fine."]);
		const tab = await Tab.open();
		const states = () => tab.frames.flatMap((frame) => (frame.type === "state" ? [frame] : []));
		await tab.until(() => states().length === 1);
		expect(tab.frames.map((frame) => frame.type)).toEqual(["view", "state"]);
		expect(states()[0]).toEqual({ type: "state", approvals: [], setups: [], cards: [] });

		tab.send("state-1", "echo state");
		await tab.until(() => tab.approvals.length === 1);
		expect(states().at(-1)).toMatchObject({ approvals: [{ tool: "dev_risky_echo" }], setups: [], cards: [] });
		tab.decide(tab.approvals[0]?.id ?? "", false);
		await tab.until((view) => texts(view).includes("Denied, fine."));
		expect(tab.approvals).toEqual([]);

		const before = states().length;
		await runInDurableObject(owner(), async (instance: UserAgent, state) => {
			state.storage.sql.exec(
				"INSERT INTO browser_tasks (id, conversation_id, title, status, started_at) VALUES ('b-done', 99, 'Done', 'success', 0)",
			);
			await instance.stopBrowserTask("b-done");
			await instance.stopBrowserTask("b-done");
		});
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(states()).toHaveLength(before);
		expect(states().at(-1)).toEqual({ type: "state", approvals: [], setups: [], cards: [] });
		tab.close();
	});
});
