import { evictDurableObject, SELF } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { describe, expect, it } from "vitest";
import { WORKER_PROMPT } from "../src/agent/browser/instructions";
import { findInSnapshot, subtree } from "../src/agent/browser/snapshot";
import { runBrowserTools } from "../src/agent/tools/run-browser";
import { UNTRUSTED_RULE } from "../src/agent/tools/untrusted";
import { kernelClient } from "../src/integrations/kernel";
import {
	ASSIGNMENT,
	approvalCard,
	chatSocket,
	complete,
	create,
	delegate,
	execute,
	isWorker,
	kernel,
	OWNER_TG,
	owner,
	PAGE,
	say,
	session,
	tasks,
	telegram,
	toolResults,
	WORKER_TOOLS,
} from "./browser-fixture";
import {
	fakeHost,
	modelRequests,
	modelView,
	ORIGIN,
	post,
	script,
	tap,
	until,
	webhook,
	withDb,
} from "./helpers";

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
		const workerView = modelView(requests.find(isWorker) ?? []);
		const worker = workerView.tools;
		expect(workerView.sections.persona).toBe([WORKER_PROMPT, UNTRUSTED_RULE].join("\n\n"));
		expect(coordinator).toContain("run_browser");
		expect(coordinator).not.toEqual(expect.arrayContaining(["manage_browsers"]));
		for (const tool of WORKER_TOOLS.filter((name) => name !== "vault_list"))
			expect(coordinator).not.toContain(tool);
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
		const audited = await withDb(session.userId, (db) =>
			db.all<{ status: string }>("SELECT status FROM audit WHERE action = 'playwright_execute'"),
		);
		expect(audited).toContainEqual({ status: "succeeded" });
	});

	it("gives failure when the worker ends without complete_browser_task, and drops its card", async () => {
		const tab = await chatSocket();
		await script(session.userId, [delegate(), "I could not do it.", "The browser task failed."]);
		await say("try it");
		await until(() => telegram.sent().includes("The browser task failed."));
		await until(() => tab.latest()?.length === 0);
		expect(tab.cards.some((cards) => cards[0]?.state === "working")).toBe(true);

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
		expect((await post(`/api/browser/tasks/${taskId}/stop`, {})).status).toBe(401);
		expect(
			(
				await post(
					`/api/browser/tasks/${taskId}/stop`,
					{},
					{ Cookie: session.cookie, Origin: "https://evil.test" },
				)
			).status,
		).toBe(403);

		const view = await post(`/api/browser/tasks/${taskId}/live-view`, {}, { Cookie: session.cookie });
		expect(await view.json()).toEqual({ url: "https://live.onkernel.test/kb1?token=secret" });

		expect((await post(`/api/browser/tasks/${taskId}/stop`, {}, { Cookie: session.cookie })).status).toBe(
			204,
		);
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

		const view = await post(`/api/browser/tasks/${taskId}/live-view`, {}, { Cookie: session.cookie });
		expect(view.status).toBe(200);
		expect((await post(`/api/browser/tasks/${taskId}/stop`, {}, { Cookie: session.cookie })).status).toBe(
			204,
		);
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

		const view = await post(`/api/browser/tasks/${card?.id}/live-view`, {}, { Cookie: session.cookie });
		expect(view.status).toBe(409);
		expect(await view.json()).toEqual({ error: "This browser has closed." });
		await until(() => tab.latest()?.length === 0);
	});

	it("frees the writer slot when Kernel lost the writer or reports it deleted", async () => {
		const writerTask = (title: string, reply: string) =>
			script(session.userId, [
				delegate(`Task: ${title}\n\nSign in.`),
				create({ save_changes: true }),
				complete("failure", "Needs takeover: a passkey."),
				"Kept.",
				reply,
			]);
		await writerTask("First sign in", "First kept.");
		await say("first");
		await until(() => telegram.sent().includes("First kept."));
		const first = kernel.browsers.get("kb1");
		if (first === undefined) throw new Error("no browser");
		first.deleted = true;

		await writerTask("Second sign in", "Second kept.");
		await say("second");
		await until(() => telegram.sent().includes("Second kept."));
		const second = kernel.browsers.get("kb2");
		if (second === undefined) throw new Error("no second browser");
		second.deleted = true;
		second.retained = true;

		await writerTask("Third sign in", "Third kept.");
		await say("third");
		await until(() => telegram.sent().includes("Third kept."));

		expect(await toolResults("manage_browsers")).toEqual([
			expect.stringContaining('Created a writable browser with session_id "kb1"'),
			expect.stringContaining('Created a writable browser with session_id "kb2"'),
			expect.stringContaining('Created a writable browser with session_id "kb3"'),
		]);
	});

	it("closes a browser that get reports deleted", async () => {
		await script(session.userId, [
			delegate(),
			create(),
			complete("failure", "Needs takeover: a CAPTCHA."),
			"Asked.",
			"Take over, please.",
		]);
		await say("open example.com");
		await until(() => telegram.sent().includes("Take over, please."));
		const browser = kernel.browsers.get("kb1");
		if (browser === undefined) throw new Error("no browser");
		browser.deleted = true;
		browser.retained = true;
		const [task] = await tasks();

		await script(session.userId, [
			delegate("Task: Read the example.com title\n\nContinue.", task?.id),
			{ tool: "manage_browsers", args: { action: "update", session_id: "kb1" } },
			{ tool: "manage_browsers", args: { action: "get", session_id: "kb1" } },
			{ tool: "manage_browsers", args: { action: "list" } },
			complete("failure", "The browser is gone."),
			"Gone.",
			"The browser closed.",
		]);
		await say("continue");
		await until(() => telegram.sent().includes("The browser closed."));

		const results = await toolResults("manage_browsers");
		expect(results.slice(1)).toEqual([
			"update needs viewport_width and viewport_height.",
			'Browser "kb1" is deleted and read-only.',
			"This task has no open browsers.",
		]);
	});

	it("deletes the browser when the worker succeeds or ends unanswered", async () => {
		await script(session.userId, [
			delegate(),
			create(),
			complete("success", "Done."),
			"Finished.",
			"All done.",
		]);
		await say("open example.com");
		await until(() => telegram.sent().includes("All done."));
		expect(kernel.active()).toEqual([]);

		await script(session.userId, [
			delegate("Task: Second look\n\nOpen example.com."),
			create(),
			{ providerError: true },
			"It broke.",
		]);
		await say("again");
		await until(() => telegram.sent().includes("It broke."));
		expect((await toolResults("run_browser"))[1]).toContain("The worker ended without a result (");
		expect(kernel.active()).toEqual([]);
		expect(
			await withDb(session.userId, (db) =>
				db.all<{ status: string }>("SELECT status FROM browser_sessions ORDER BY id"),
			),
		).toEqual([{ status: "closed" }, { status: "closed" }]);
	});

	it("cancels the worker's pending approval when run_browser is cancelled", async () => {
		await script(session.userId, [
			delegate("Task: Post a comment\n\nPost hello."),
			create(),
			{ tool: "request_approval", args: { site: "example.com", action: "Post comment", details: "hello" } },
		]);
		await say("post hello");
		await approvalCard();
		const [task] = await tasks();
		if (task === undefined) throw new Error("no task");
		const closed: string[] = [];
		await withDb(session.userId, async (db) => {
			const [entry] = runBrowserTools({
				db,
				now: Date.now,
				browsers: kernelClient({ KERNEL_API_KEY: "test" }, () => undefined),
				syncUi: async () => {},
				approvalClosed: async (approval) => {
					closed.push(approval.status);
				},
				browserModel: { model: { provider: "faux", modelId: "faux" }, thinkingLevel: "off" },
				workerTools: () => [],
			});
			const pending = await db.all<{ taskId: number }>(
				"SELECT task_id AS taskId FROM approvals WHERE status = 'pending'",
			);
			const api = {
				memo: async () => task.id,
				conversation: async () => undefined,
				getTask: async (id: number) =>
					pending.some((row) => row.taskId === id) ? { conversationId: task.conversationId } : undefined,
			};
			await entry?.tool.cancel?.(
				{ message: ASSIGNMENT },
				api as unknown as Parameters<NonNullable<typeof entry.tool.cancel>>[1],
				BACKGROUND_CONTEXT,
			);
		});
		expect(
			await withDb(session.userId, (db) => db.all<{ status: string }>("SELECT status FROM approvals")),
		).toEqual([{ status: "cancelled" }]);
		expect(closed).toEqual(["cancelled"]);
		expect(kernel.active()).toEqual([]);
		expect((await tasks())[0]?.status).toBe("cancelled");
	});
});
describe("snapshot helpers", () => {
	const TRAP = [
		"- generic [ref=e1]:",
		'  - heading "Click [ref=e2] now" [level=1] [ref=e9]',
		"  - paragraph [ref=e8]: also [ref=e2] here",
		'  - button "X" [ref=e2]',
		'  - link "Preferences" [ref=e3]',
	].join("\n");

	it("finds a ref only in the node's attributes, never in page text", () => {
		expect(subtree(TRAP, "e2")).toBe('- button "X" [ref=e2]');
		expect(subtree(TRAP, "e1")?.split("\n")).toHaveLength(5);
	});

	it("matches a one-character query and never the ref syntax", () => {
		expect(findInSnapshot(TRAP, "X")).toEqual(['- button "X" [ref=e2]']);
		expect(findInSnapshot(TRAP, "ref")).toEqual(['- link "Preferences" [ref=e3]']);
		expect(findInSnapshot(PAGE, "ref")).toEqual([]);
	});
});
describe("kernel client", () => {
	it("sends browsers.create and profiles.create once, so a timeout after Kernel acted cannot make a second one", async () => {
		const posts: string[] = [];
		const host = fakeHost("api.onkernel.com", ({ url, method }) => {
			if (method === "POST") {
				posts.push(url.pathname);
				return Response.json({ message: "unavailable" }, { status: 503 });
			}
			return url.pathname === "/profiles/known"
				? Response.json({ id: "profile-1", name: "known" })
				: Response.json({ message: "not found" }, { status: 404 });
		});
		try {
			const browsers = kernelClient({ KERNEL_API_KEY: "test" }, () => undefined);
			for (const profile of ["new", "known"])
				expect((await browsers.create({ profile, saveChanges: true, timeoutSeconds: 60 })).ok).toBe(false);
			expect(posts).toEqual(["/profiles", "/browsers"]);
		} finally {
			host.restore();
		}
	});

	it("looks a profile up once per name, again after a failed lookup, and keeps Kernel's error message", async () => {
		const calls: string[] = [];
		let down = true;
		const host = fakeHost("api.onkernel.com", ({ url, method }) => {
			calls.push(`${method} ${url.pathname}`);
			if (url.pathname === "/profiles/owner") {
				if (!down) return Response.json({ id: "profile-1", name: "owner" });
				down = false;
				return Response.json({ message: "profile store is down" }, { status: 400 });
			}
			return Response.json({ session_id: "kb1", profile_save_changes: false, deleted_at: null });
		});
		try {
			const browsers = kernelClient({ KERNEL_API_KEY: "test" }, () => undefined);
			const create = () => browsers.create({ profile: "owner", saveChanges: false, timeoutSeconds: 60 });
			expect(await create()).toEqual({
				ok: false,
				error: "failed",
				detail: "HTTP 400: profile store is down",
			});
			expect((await create()).ok).toBe(true);
			expect((await create()).ok).toBe(true);
			expect(calls).toEqual([
				"GET /profiles/owner",
				"GET /profiles/owner",
				"POST /browsers",
				"POST /browsers",
			]);
		} finally {
			host.restore();
		}
	});
});
