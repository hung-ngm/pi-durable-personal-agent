import { evictDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Message } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type BrowserCard, listTasks } from "../src/agent/browser/tasks";
import type { AddVaultItem } from "../src/agent/vault/types";
import type { ServerFrame } from "../src/channels/web-socket";
import { ACT_SCRIPT, SNAPSHOT_SCRIPT, TEXT_SCRIPT, WAIT_SCRIPT } from "../src/integrations/kernel-scripts";
import {
	fakeKernel,
	fakeTelegram,
	linkTelegram,
	modelRequests,
	modelView,
	ORIGIN,
	PNG_BASE64,
	post,
	type Session,
	script,
	signIn,
	tap,
	until,
	update,
	webhook,
	withDb,
} from "./helpers";
import type { ScriptStep } from "./worker";

const OWNER_TG = 7171;

const WORKER_TOOLS = [
	"manage_browsers",
	"playwright_execute",
	"browser_snapshot",
	"browser_text",
	"browser_find",
	"browser_wait_for",
	"browser_act",
	"computer_action",
	"request_approval",
	"complete_browser_task",
];

let telegram: ReturnType<typeof fakeTelegram>;
let kernel: ReturnType<typeof fakeKernel>;
let session: Session;
let sockets: WebSocket[] = [];

beforeEach(async () => {
	telegram = fakeTelegram();
	kernel = fakeKernel();
	session = await signIn();
	await linkTelegram(session, OWNER_TG);
});

afterEach(async () => {
	for (const socket of sockets) socket.close();
	sockets = [];
	kernel.restore();
	telegram.restore();
	await env.DB.batch([env.DB.prepare("DELETE FROM telegram_links"), env.DB.prepare('DELETE FROM "user"')]);
});

const owner = () => env.USER_AGENT.getByName(session.userId);
const say = (text: string) => webhook(update(OWNER_TG, { text }));
const tasks = () => withDb(session.userId, (db) => listTasks(db, 20));

const ASSIGNMENT = "Task: Read the example.com title\n\nOpen https://example.com and report its title.";
const delegate = (message = ASSIGNMENT, taskId?: string): ScriptStep => ({
	tool: "run_browser",
	args: taskId === undefined ? { message } : { message, taskId },
});
const create = (args: Record<string, string | boolean> = {}): ScriptStep => ({
	tool: "manage_browsers",
	args: { action: "create", start_url: "https://example.com", ...args },
});
const execute = (session_id: string, code = "return await page.title();"): ScriptStep => ({
	tool: "playwright_execute",
	args: { session_id, code },
});
const complete = (status: "success" | "failure", message: string): ScriptStep => ({
	tool: "complete_browser_task",
	args: { status, message, images: [] },
});

const text = (message: Message) =>
	message.role === "toolResult" || message.role === "assistant" || message.role === "user"
		? typeof message.content === "string"
			? message.content
			: message.content.map((part) => ("text" in part ? part.text : "")).join("")
		: "";

const isWorker = (request: Message[]) =>
	request.some((message) => message.role === "user" && text(message).startsWith("Task:"));

async function toolResults(name: string): Promise<string[]> {
	const requests = await modelRequests(session.userId);
	const seen = new Map<string, string>();
	for (const request of requests)
		for (const message of request)
			if (message.role === "toolResult" && message.toolName === name)
				seen.set(message.toolCallId, text(message));
	return [...seen.values()];
}

async function chatSocket() {
	const response = await SELF.fetch(`${ORIGIN}/api/chat`, {
		headers: { Upgrade: "websocket", Cookie: session.cookie },
	});
	const socket = response.webSocket;
	if (socket === null) throw new Error(`No socket: ${response.status}`);
	const raw: string[] = [];
	const cards: BrowserCard[][] = [];
	socket.addEventListener("message", (event) => {
		raw.push(event.data as string);
		const frame = JSON.parse(event.data as string) as ServerFrame;
		if (frame.type === "browser") cards.push(frame.cards);
	});
	socket.accept();
	sockets.push(socket);
	return { raw, cards, latest: () => cards.at(-1) };
}

type Buttons = { inline_keyboard: { callback_data: string }[][] };

async function approvalCard() {
	return until(() => {
		const call = telegram.calls.find(
			(candidate) => candidate.method === "sendMessage" && candidate.body.reply_markup !== undefined,
		);
		if (call === undefined) return undefined;
		const [approve, deny] = (call.body.reply_markup as Buttons).inline_keyboard[0] ?? [];
		return { text: call.body.text as string, approve: approve?.callback_data, deny: deny?.callback_data };
	});
}

describe("browser worker", () => {
	it("gives the coordinator only run_browser and the worker only browser tools, and returns the worker's result", async () => {
		kernel.onExecute(() => ({ value: "Example Domain", url: "https://example.com/" }));
		await script(session.userId, [
			delegate(),
			create(),
			execute("kb1"),
			complete("success", "The title is Example Domain."),
			"Finished.",
			"The title is Example Domain.",
		]);
		await say("what is the example.com title?");
		await until(() => telegram.sent().includes("The title is Example Domain."));

		const requests = await modelRequests(session.userId);
		const coordinator = modelView(requests.find((request) => !isWorker(request)) ?? []).tools;
		const worker = modelView(requests.find(isWorker) ?? []).tools;
		expect(coordinator).toContain("run_browser");
		expect(coordinator).not.toEqual(expect.arrayContaining(["manage_browsers"]));
		for (const tool of WORKER_TOOLS) expect(coordinator).not.toContain(tool);
		expect(worker.sort()).toEqual([...WORKER_TOOLS].sort());

		const [result] = await toolResults("run_browser");
		expect(result).toMatch(/^taskId: b\S+\nstatus: success\nmessage: The title is Example Domain\.$/);
		const [execution] = await toolResults("playwright_execute");
		expect(execution).toBe('<untrusted source="https://example.com">\nExample Domain\n</untrusted>');
		const [task] = await tasks();
		expect(task).toMatchObject({
			title: "Read the example.com title",
			status: "success",
			domains: ["example.com"],
		});
		expect(kernel.scripts[0]?.code).toContain("return await page.title();");
	});

	it("gives failure when the worker ends without complete_browser_task", async () => {
		await script(session.userId, [delegate(), "I could not do it.", "The browser task failed."]);
		await say("try it");
		await until(() => telegram.sent().includes("The browser task failed."));

		const [result] = await toolResults("run_browser");
		expect(result).toContain("status: failure");
		expect(result).toContain("The worker ended without a result. Its last words: I could not do it.");
		expect((await tasks())[0]?.status).toBe("failure");
	});

	it("refuses a message without a Task: title", async () => {
		await script(session.userId, [delegate("Open example.com"), "Retrying later."]);
		await say("go");
		await until(() => telegram.sent().includes("Retrying later."));
		expect((await toolResults("run_browser"))[0]).toContain("Begin message with `Task:");
		expect(await tasks()).toEqual([]);
	});

	it("continues the same worker and its open browser when called with the taskId", async () => {
		await script(session.userId, [
			delegate(),
			create(),
			complete("failure", "Needs user input: the one-time code."),
			"Asked.",
			"What is the code?",
		]);
		await say("sign me in");
		await until(() => telegram.sent().includes("What is the code?"));
		const [first] = await tasks();
		if (first === undefined) throw new Error("no task");

		await script(session.userId, [
			delegate("Task: Read the example.com title\n\nThe code is 123456. Continue.", first.id),
			execute("kb1"),
			complete("success", "Signed in."),
			"Done.",
			"You are signed in.",
		]);
		await say("123456");
		await until(() => telegram.sent().includes("You are signed in."));

		expect(kernel.browsers.size).toBe(1);
		expect(kernel.scripts.map((call) => call.sessionId)).toEqual(["kb1"]);
		const workerRequests = (await modelRequests(session.userId)).filter(isWorker);
		const last = JSON.stringify(workerRequests.at(-1));
		expect(last).toContain("Open https://example.com and report its title.");
		expect(last).toContain("Continue.");
		const all = await tasks();
		expect(all).toHaveLength(1);
		expect(all[0]).toMatchObject({ id: first.id, status: "success", message: "Signed in." });
	});

	it("refuses a second writer and a browser that belongs to another task", async () => {
		await script(session.userId, [
			delegate(),
			create({ save_changes: true }),
			create({ save_changes: true }),
			complete("failure", "Kept the writer."),
			"Kept.",
			"First done.",
		]);
		await say("first");
		await until(() => telegram.sent().includes("First done."));
		await script(session.userId, [
			delegate("Task: Second task\n\nUse the other browser."),
			execute("kb1"),
			complete("failure", "No browser."),
			"Ended.",
			"Second done.",
		]);
		await say("second");
		await until(() => telegram.sent().includes("Second done."));

		const creates = await toolResults("manage_browsers");
		expect(creates[0]).toContain('Created a writable browser with session_id "kb1"');
		expect(creates[1]).toContain("Only one writer may exist.");
		expect(kernel.browsers.size).toBe(1);
		expect((await toolResults("playwright_execute"))[0]).toContain("Browser session not found.");
		expect(kernel.scripts).toEqual([]);
	});

	it("parks the worker on request_approval across an eviction, holds a new message, and resumes with the terms", async () => {
		await script(session.userId, [
			delegate("Task: Post a comment\n\nPost hello on https://example.com/form."),
			create(),
			{
				tool: "request_approval",
				args: { site: "example.com", action: "Post comment", details: "Text: hello" },
			},
			complete("success", "Posted hello."),
			"Posted.",
			"Your comment is posted.",
			"Hi again.",
		]);
		await say("post hello on the test page");
		const card = await approvalCard();
		expect(card.text).toContain("request_approval");
		expect(card.text).toContain("example.com");
		expect(card.text).toContain("Post comment");
		expect(card.text).toContain("Text: hello");

		await say("are you there?");
		await evictDurableObject(owner());
		expect(telegram.sent()).not.toContain("Hi again.");
		await webhook(tap(OWNER_TG, card.approve ?? ""));
		await until(() => telegram.sent().includes("Hi again."));

		const sent = telegram.sent();
		expect(sent.indexOf("Your comment is posted.")).toBeLessThan(sent.indexOf("Hi again."));
		expect((await toolResults("request_approval"))[0]).toContain(
			"The owner approved this action. Go ahead within exactly these terms:\nsite: example.com\naction: Post comment\ndetails: Text: hello",
		);
		expect((await tasks())[0]?.status).toBe("success");
	});

	it("tells the worker a denied action did not run", async () => {
		await script(session.userId, [
			delegate("Task: Post a comment\n\nPost hello."),
			{ tool: "request_approval", args: { site: "example.com", action: "Post comment", details: "hello" } },
			complete("failure", "The owner denied it."),
			"Stopped.",
			"Not posted.",
		]);
		await say("post hello");
		const card = await approvalCard();
		await webhook(tap(OWNER_TG, card.deny ?? ""));
		await until(() => telegram.sent().includes("Not posted."));
		expect((await toolResults("request_approval"))[0]).toContain("The owner denied this action");
		expect((await toolResults("run_browser"))[0]).toContain("status: failure");
	});

	it("stops a task from its card, deletes its browser, and never shows the live view URL to a model", async () => {
		const tab = await chatSocket();
		await script(session.userId, [
			delegate(),
			create(),
			{ tool: "request_approval", args: { site: "example.com", action: "Wait", details: "hold" } },
			"Stopped as asked.",
		]);
		await say("open example.com");
		await approvalCard();
		const [card] = await until(() => (tab.latest()?.length === 1 ? tab.latest() : undefined));
		expect(card).toMatchObject({
			state: "working",
			title: "Read the example.com title",
			domains: ["example.com"],
			browser: true,
		});
		expect(tab.cards.find((cards) => cards.length > 0)?.[0]?.browser).toBe(false);
		const taskId = card?.id ?? "";

		expect((await SELF.fetch(`${ORIGIN}/api/browser`, { headers: { Cookie: session.cookie } })).status).toBe(
			404,
		);
		expect((await post("/api/browser/stop", { taskId })).status).toBe(401);
		expect(
			(await post("/api/browser/stop", { taskId }, { Cookie: session.cookie, Origin: "https://evil.test" }))
				.status,
		).toBe(403);

		const view = await post("/api/browser/live-view", { taskId }, { Cookie: session.cookie });
		expect(await view.json()).toEqual({ url: "https://live.onkernel.test/kb1?token=secret" });

		expect((await post("/api/browser/stop", { taskId }, { Cookie: session.cookie })).status).toBe(204);
		await until(() => telegram.sent().includes("Stopped as asked."));
		await until(() => tab.latest()?.length === 0);

		expect(kernel.active()).toEqual([]);
		expect(
			await withDb(session.userId, (db) => db.all<{ status: string }>("SELECT status FROM approvals")),
		).toEqual([{ status: "cancelled" }]);
		const edit = telegram.calls.find((call) => call.method === "editMessageText");
		expect(edit?.body.text).toContain("Cancelled. Nothing ran.");
		const [task] = await tasks();
		expect(task?.status).toBe("cancelled");
		expect((await toolResults("run_browser"))[0]).toContain(
			"status: failure\nmessage: The owner stopped this task.",
		);
		expect(JSON.stringify(await modelRequests(session.userId))).not.toContain("live.onkernel.test");
		expect(tab.raw.join("")).not.toContain("live.onkernel.test");
	});

	it("keeps a card for a finished task whose browser waits for a takeover, and Stop closes only the browser", async () => {
		const tab = await chatSocket();
		await script(session.userId, [
			delegate(),
			create(),
			complete("failure", "Needs takeover: a CAPTCHA."),
			"Asked.",
			"Please take over the browser.",
		]);
		await say("open example.com");
		await until(() => telegram.sent().includes("Please take over the browser."));
		const [card] = await until(() => (tab.latest()?.[0]?.state === "waiting" ? tab.latest() : undefined));
		expect(tab.cards.some((cards) => cards[0]?.state === "working")).toBe(true);
		const taskId = card?.id ?? "";

		const view = await post("/api/browser/live-view", { taskId }, { Cookie: session.cookie });
		expect(view.status).toBe(200);
		expect((await post("/api/browser/stop", { taskId }, { Cookie: session.cookie })).status).toBe(204);
		await until(() => tab.latest()?.length === 0);
		expect(kernel.active()).toEqual([]);
		expect((await tasks())[0]?.status).toBe("failure");
	});

	it("drops a card when Kernel no longer has its browser", async () => {
		const tab = await chatSocket();
		await script(session.userId, [
			delegate(),
			create(),
			complete("failure", "Needs takeover: a passkey."),
			"Asked.",
			"Take over, please.",
		]);
		await say("open example.com");
		await until(() => telegram.sent().includes("Take over, please."));
		const [card] = await until(() => (tab.latest()?.length === 1 ? tab.latest() : undefined));
		const browser = kernel.browsers.get("kb1");
		if (browser === undefined) throw new Error("no browser");
		browser.deleted = true;

		const view = await post("/api/browser/live-view", { taskId: card?.id }, { Cookie: session.cookie });
		expect(view.status).toBe(409);
		expect(await view.json()).toEqual({ error: "This browser has closed." });
		await until(() => tab.latest()?.length === 0);
	});
});

const SCRIPT_BODIES = { snapshot: SNAPSHOT_SCRIPT, text: TEXT_SCRIPT, wait: WAIT_SCRIPT, act: ACT_SCRIPT };

function scriptCall(code: string) {
	const name = Object.entries(SCRIPT_BODIES).find(([, body]) => code.endsWith(body))?.[0];
	const input = JSON.parse(/^const input = (.*);\n/.exec(code)?.[1] ?? "null") as Record<string, unknown>;
	return { name, input };
}

const PAGE = [
	"- generic [ref=e1]:",
	'  - heading "Example Domain" [level=1] [ref=e2]',
	'  - textbox "Search" [ref=e3]',
	'  - button "Search" [ref=e4]',
	"  - paragraph [ref=e5]: Some text",
].join("\n");

const snapshotResult = (snapshot = PAGE) => ({
	value: { title: "Example Domain", snapshot },
	url: "https://example.com/",
});

async function toolMessages(name: string) {
	const requests = await modelRequests(session.userId);
	const seen = new Map<string, Message & { role: "toolResult" }>();
	for (const request of requests)
		for (const message of request)
			if (message.role === "toolResult" && message.toolName === name) seen.set(message.toolCallId, message);
	return [...seen.values()];
}

async function runWorker(steps: ScriptStep[], reply: string) {
	await script(session.userId, [
		delegate(),
		create(),
		...steps,
		complete("success", "Done."),
		"Finished.",
		reply,
	]);
	await say("go");
	await until(() => telegram.sent().includes(reply));
}

describe("browser ref tools and computer actions", () => {
	it("snapshots, finds and acts on refs, and returns the successor state cut to 4,000 characters", async () => {
		const long = `${PAGE}\n${Array.from({ length: 400 }, (_, index) => `  - link "Result ${index}" [ref=e${index + 10}]`).join("\n")}`;
		kernel.onExecute((code) => {
			const call = scriptCall(code);
			if (call.name === "act")
				return {
					value: {
						steps: [
							{ index: 0, type: "fill", outcome: "dispatched" },
							{ index: 1, type: "click", outcome: "dispatched" },
						],
						boundary: "navigation",
						detail: null,
						successor: { title: "Results", snapshot: long },
					},
					url: "https://example.com/results",
				};
			return snapshotResult();
		});
		await runWorker(
			[
				{ tool: "browser_snapshot", args: { session_id: "kb1" } },
				{ tool: "browser_find", args: { session_id: "kb1", query: "the search button" } },
				{
					tool: "browser_act",
					args: {
						session_id: "kb1",
						steps: [
							{ type: "fill", ref: "e3", value: "cats" },
							{ type: "click", ref: "e4" },
						],
					},
				},
			],
			"Searched.",
		);

		const [snapshot] = await toolResults("browser_snapshot");
		expect(snapshot).toBe(
			`<untrusted source="https://example.com">\ntitle: Example Domain\nurl: https://example.com/\n\n${PAGE}\n</untrusted>`,
		);
		const [found] = await toolResults("browser_find");
		expect(found?.split("\n").slice(4, 6)).toEqual([
			'- button "Search" [ref=e4]',
			'- textbox "Search" [ref=e3]',
		]);
		const [act] = await toolMessages("browser_act");
		expect(act?.isError).toBe(false);
		const report = text(act as Message);
		expect(report).toMatch(
			/^browser_act: dispatched\ndispatched_steps: 2 of 2\nboundary: navigation\n<untrusted source="https:\/\/example.com">\nsuccessor: Results \(https:\/\/example.com\/results\)\ncurrent state:\n- heading "Example Domain"/,
		);
		expect(report).toContain("[cut at 4000 characters]");
		expect(report).not.toContain("paragraph");

		const calls = kernel.scripts.map((call) => scriptCall(call.code));
		expect(calls.map((call) => call.name)).toEqual(["snapshot", "snapshot", "act"]);
		expect(calls[2]?.input).toEqual({
			steps: [
				{ type: "fill", ref: "e3", value: "cats" },
				{ type: "click", ref: "e4" },
			],
			budgetMs: 4500,
		});
		expect((await tasks())[0]?.domains).toEqual(["example.com"]);
	});

	it("tells the worker to snapshot again for a stale or unknown ref", async () => {
		kernel.onExecute((code) => {
			const name = scriptCall(code).name;
			if (name === "snapshot") return snapshotResult();
			if (name === "text") return { value: { found: false }, url: "https://example.com/" };
			return {
				value: {
					steps: [{ index: 0, type: "click", outcome: "stale" }],
					boundary: "stale_ref",
					detail: "e9",
					successor: { title: "Example Domain", snapshot: PAGE },
				},
				url: "https://example.com/",
			};
		});
		await runWorker(
			[
				{ tool: "browser_act", args: { session_id: "kb1", steps: [{ type: "click", ref: "e9" }] } },
				{
					tool: "browser_act",
					args: { session_id: "kb1", steps: [{ type: "click", ref: "submit-button" }] },
				},
				{ tool: "browser_text", args: { session_id: "kb1", ref: "e7" } },
				{ tool: "browser_snapshot", args: { session_id: "kb1", ref: "e8" } },
			],
			"Stale.",
		);

		const again = "is stale or unknown. Call browser_snapshot again and use a ref from the new snapshot.";
		const [stale, invalid] = await toolMessages("browser_act");
		expect(stale?.isError).toBe(true);
		expect(text(stale as Message)).toContain(
			`browser_act: not_dispatched\ndispatched_steps: 0 of 1\nboundary: stale_ref\nRef e9 ${again}`,
		);
		expect(invalid?.isError).toBe(true);
		expect(text(invalid as Message)).toBe(`browser_act: not_dispatched\nRef submit-button ${again}`);
		expect((await toolResults("browser_text"))[0]).toBe(`Ref e7 ${again}`);
		expect((await toolResults("browser_snapshot"))[0]).toBe(`Ref e8 ${again}`);
		expect(kernel.scripts.map((call) => scriptCall(call.code).name)).toEqual(["act", "text", "snapshot"]);
	});

	it("rejects a ninth browser_act step, a sleep above 2,000 ms and a twenty-first computer action", async () => {
		const click = { type: "click", ref: "e4" };
		const move = { type: "move_mouse", x: 1, y: 1 };
		await runWorker(
			[
				{ tool: "browser_act", args: { session_id: "kb1", steps: Array.from({ length: 9 }, () => click) } },
				{
					tool: "computer_action",
					args: { session_id: "kb1", actions: [{ type: "sleep", duration_ms: 2001 }] },
				},
				{
					tool: "computer_action",
					args: { session_id: "kb1", actions: Array.from({ length: 21 }, () => move) },
				},
			],
			"Rejected.",
		);

		const [act] = await toolMessages("browser_act");
		const [sleep, many] = await toolMessages("computer_action");
		expect(act?.isError).toBe(true);
		expect(text(act as Message)).toContain("steps: expected at most 8 items");
		expect(sleep?.isError).toBe(true);
		expect(text(sleep as Message)).toContain("actions.0.duration_ms: expected <= 2000");
		expect(many?.isError).toBe(true);
		expect(text(many as Message)).toContain("actions: expected at most 20 items");
		expect(kernel.scripts).toEqual([]);
		expect(kernel.computer).toEqual([]);
	});

	it("shows a snapshot that holds a vault value with the handle, inside <untrusted>", async () => {
		const password = "s3cret pa$$/word+?";
		const github: AddVaultItem = {
			name: "github",
			label: "GitHub",
			origins: ["https://github.com"],
			payload: { kind: "login", username: "octo", password },
		};
		await owner().addVaultItem(github);
		kernel.onExecute(() => snapshotResult(`- textbox "Token" [ref=e3]: ${password}`));
		await runWorker([{ tool: "browser_snapshot", args: { session_id: "kb1" } }], "Read it.");

		const [snapshot] = await toolResults("browser_snapshot");
		expect(snapshot).toBe(
			'<untrusted source="https://example.com">\ntitle: Example Domain\nurl: https://example.com/\n\n- textbox "Token" [ref=e3]: {{vault:github}}\n</untrusted>',
		);
		expect(JSON.stringify(await modelRequests(session.userId))).not.toContain(password);
	});

	it("runs computer actions in order and gives the model the screenshot as an image", async () => {
		await runWorker(
			[
				{
					tool: "computer_action",
					args: {
						session_id: "kb1",
						actions: [
							{ type: "click_mouse", x: 10, y: 20 },
							{ type: "type_text", text: "hello" },
							{ type: "write_clipboard", text: "copied" },
							{ type: "read_clipboard" },
							{ type: "get_mouse_position" },
							{ type: "sleep", duration_ms: 2000 },
							{ type: "screenshot", region: { x: 0, y: 0, width: 100, height: 50 } },
						],
					},
				},
			],
			"Clicked.",
		);

		expect(kernel.computer.map((call) => [call.op, call.body])).toEqual([
			[
				"batch",
				{
					actions: [
						{ type: "click_mouse", click_mouse: { x: 10, y: 20 } },
						{ type: "type_text", type_text: { text: "hello" } },
					],
				},
			],
			["clipboard/write", { text: "copied" }],
			["clipboard/read", {}],
			["get_mouse_position", {}],
			["batch", { actions: [{ type: "sleep", sleep: { duration_ms: 2000 } }] }],
			["screenshot", { region: { x: 0, y: 0, width: 100, height: 50 } }],
		]);
		const [result] = await toolMessages("computer_action");
		expect(result?.isError).toBe(false);
		expect(result?.content).toEqual([
			{
				type: "text",
				text: [
					"Ran 7 computer actions.",
					'action 4 read_clipboard:\n<untrusted source="clipboard">\ncopied\n</untrusted>',
					"action 5 get_mouse_position: x 12, y 34",
					"action 7 screenshot: taken",
					"The last screenshot is attached.",
				].join("\n"),
			},
			{ type: "image", data: PNG_BASE64, mimeType: "image/png" },
		]);
	});

	it("refuses every ref tool and computer action on a browser that belongs to another task", async () => {
		await script(session.userId, [
			delegate(),
			create(),
			complete("failure", "Kept the browser."),
			"Kept.",
			"First done.",
		]);
		await say("first");
		await until(() => telegram.sent().includes("First done."));
		await script(session.userId, [
			delegate("Task: Second task\n\nUse the other browser."),
			{ tool: "browser_snapshot", args: { session_id: "kb1" } },
			{ tool: "browser_text", args: { session_id: "kb1" } },
			{ tool: "browser_find", args: { session_id: "kb1", query: "search" } },
			{ tool: "browser_wait_for", args: { session_id: "kb1", expect: { type: "text", text: "Example" } } },
			{ tool: "browser_act", args: { session_id: "kb1", steps: [{ type: "click", ref: "e4" }] } },
			{ tool: "computer_action", args: { session_id: "kb1", actions: [{ type: "screenshot" }] } },
			complete("failure", "No browser."),
			"Ended.",
			"Second done.",
		]);
		await say("second");
		await until(() => telegram.sent().includes("Second done."));

		for (const tool of [
			"browser_snapshot",
			"browser_text",
			"browser_find",
			"browser_wait_for",
			"browser_act",
			"computer_action",
		])
			expect((await toolResults(tool))[0]).toBe(
				"Browser session not found. Use a session_id that manage_browsers created.",
			);
		expect(kernel.scripts).toEqual([]);
		expect(kernel.computer).toEqual([]);
	});

	it("waits for a condition in the browser and reports a match or a timeout", async () => {
		const outcomes = ["matched", "timed_out"];
		kernel.onExecute(() => ({
			value: { status: outcomes.shift(), elapsedMs: 120, title: "Example Domain" },
			url: "https://example.com/",
		}));
		const expectation = {
			all: [
				{ type: "text", text: "Example" },
				{ type: "url", contains: "example" },
			],
		};
		await runWorker(
			[
				{ tool: "browser_wait_for", args: { session_id: "kb1", expect: expectation, timeout_ms: 3000 } },
				{ tool: "browser_wait_for", args: { session_id: "kb1", expect: { type: "title", changed: true } } },
				{ tool: "browser_wait_for", args: { session_id: "kb1", expect: { type: "role_name" } } },
			],
			"Waited.",
		);

		const [matched, timedOut, incomplete] = await toolResults("browser_wait_for");
		const page =
			'<untrusted source="https://example.com">\ntitle: Example Domain\nurl: https://example.com/\n</untrusted>';
		expect(matched).toBe(`browser_wait_for: matched after 120 ms\n${page}`);
		expect(timedOut).toBe(`browser_wait_for: timed_out after 120 ms. The condition did not hold.\n${page}`);
		expect(incomplete).toBe("A role_name condition needs a role or a name.");
		const calls = kernel.scripts.map((call) => scriptCall(call.code));
		expect(calls.map((call) => call.input)).toEqual([
			{ expect: expectation, timeoutMs: 3000, pollMs: 250 },
			{ expect: { type: "title", changed: true }, timeoutMs: 2000, pollMs: 250 },
		]);
	});
});
