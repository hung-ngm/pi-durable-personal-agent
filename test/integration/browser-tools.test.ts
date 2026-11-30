import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Message } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { saveImage } from "../../src/agent/domains/browser/images";
import type { AddVaultItem } from "../../src/agent/domains/vault/types";
import { modelRequests, script, withDb } from "../support/agent";
import { ORIGIN } from "../support/auth";
import {
	capture,
	complete,
	create,
	delegate,
	IMAGE,
	kernel,
	kernelSequence,
	owner,
	PAGE,
	runWorker,
	say,
	scriptCall,
	seedImages,
	session,
	snapshotResult,
	tasks,
	telegram,
	text,
	toolMessages,
	toolResults,
} from "../support/browser";
import { PNG_BASE64 } from "../support/kernel";
import { until } from "../support/wait";

describe("browser ref tools and computer actions", () => {
	it("snapshots, acts on one ref, and returns the interactive successor state cut to 4,000 characters", async () => {
		const long = `${PAGE}\n${Array.from({ length: 400 }, (_, index) => `  - link "Result ${index}" [ref=e${index + 10}]`).join("\n")}`;
		kernel.onExecute((code) => {
			if (scriptCall(code).name === "act")
				return {
					value: { outcome: "done", error: null, successor: { title: "Results", snapshot: long } },
					url: "https://example.com/results",
				};
			return snapshotResult();
		});
		await runWorker(
			[
				{ tool: "browser_snapshot", args: { session_id: "kb1" } },
				{ tool: "browser_snapshot", args: { session_id: "kb1", filter: "interactive" } },
				{
					tool: "browser_act",
					args: { session_id: "kb1", action: { type: "fill", ref: "e3", value: "cats" } },
				},
			],
			"Searched.",
		);

		const [snapshot, buttons] = await toolResults("browser_snapshot");
		expect(snapshot).toBe(
			`<untrusted source="https://example.com">\ntitle: Example Domain\nurl: https://example.com/\n\n${PAGE}\n</untrusted>`,
		);
		expect(buttons?.split("\n").slice(4, -1)).toEqual([
			'- heading "Example Domain" [level=1] [ref=e2]',
			'- textbox "Search" [ref=e3]',
			'- button "Search" [ref=e4]',
		]);
		const [act] = await toolMessages("browser_act");
		expect(act?.isError).toBe(false);
		const report = text(act as Message);
		expect(report).toMatch(
			/^browser_act: dispatched\n<untrusted source="https:\/\/example.com">\npage: Results \(https:\/\/example.com\/results\)\n- heading "Example Domain"/,
		);
		expect(report).toContain("[cut at 4000 characters]");
		expect(report).not.toContain("paragraph");

		const calls = kernel.scripts.map((call) => scriptCall(call.code));
		expect(calls.map((call) => call.name)).toEqual(["snapshot", "snapshot", "act"]);
		expect(calls[2]?.input).toEqual({ action: { type: "fill", ref: "e3", value: "cats" } });
		expect((await tasks())[0]?.domains).toEqual(["example.com"]);
		const audited = await withDb(session.userId, (db) =>
			db.all<{ action: string; status: string }>(
				"SELECT action, status FROM audit WHERE detail LIKE '%\"cats\"%' OR action = 'browser_snapshot'",
			),
		);
		expect(audited).toEqual([{ action: "browser_act", status: "succeeded" }]);
	});

	it("reports a script result of the wrong shape as unexpected and still records the page's domain", async () => {
		kernel.onExecute(() => ({ value: { title: 42 }, url: "https://news.example.org/" }));
		await runWorker([{ tool: "browser_snapshot", args: { session_id: "kb1" } }], "Odd page.");

		const [snapshot] = await toolMessages("browser_snapshot");
		expect(snapshot?.isError).toBe(true);
		expect(await toolResults("browser_snapshot")).toEqual([
			"Kernel returned an unexpected result. Call browser_snapshot again.",
		]);
		expect((await tasks())[0]?.domains).toContain("news.example.org");
	});

	it("tells the worker to snapshot again for a stale or unknown ref, and reports a failed action as uncertain", async () => {
		const outcomes = [
			{ outcome: "stale", error: null, successor: { error: "stale ref" } },
			{
				outcome: "failed",
				error: "Timeout 3000ms exceeded.",
				successor: { title: "Example Domain", snapshot: PAGE },
			},
		];
		kernel.onExecute(() => ({ value: outcomes.shift(), url: "https://example.com/" }));
		await runWorker(
			[
				{ tool: "browser_act", args: { session_id: "kb1", action: { type: "click", ref: "e9" } } },
				{ tool: "browser_act", args: { session_id: "kb1", action: { type: "click", ref: "submit-button" } } },
				{ tool: "browser_act", args: { session_id: "kb1", action: { type: "hover", ref: "e4" } } },
			],
			"Stale.",
		);

		const again = "is stale or unknown. Call browser_snapshot again and use a ref from the new snapshot.";
		const [stale, invalid, failed] = await toolMessages("browser_act");
		expect(stale?.isError).toBe(true);
		expect(text(stale as Message)).toBe(`browser_act: not_dispatched\nRef e9 ${again}`);
		expect(invalid?.isError).toBe(true);
		expect(text(invalid as Message)).toBe(`browser_act: not_dispatched\nRef submit-button ${again}`);
		expect(text(failed as Message)).toMatch(
			/^browser_act: uncertain\n<untrusted source="https:\/\/example.com">\nfailed: Timeout 3000ms exceeded.\npage: Example Domain/,
		);
		expect(kernel.scripts.map((call) => scriptCall(call.code).name)).toEqual(["act", "act"]);
	});

	it("rejects a browser_act wait above 4,000 ms, a sleep above 2,000 ms and a twenty-first computer action", async () => {
		const move = { type: "move_mouse", x: 1, y: 1 };
		await runWorker(
			[
				{ tool: "browser_act", args: { session_id: "kb1", action: { type: "wait", ms: 4001 } } },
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
		expect(text(act as Message)).toContain("action.ms: expected <= 4000");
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
			{ tool: "browser_act", args: { session_id: "kb1", action: { type: "click", ref: "e4" } } },
			{ tool: "computer_action", args: { session_id: "kb1", actions: [{ type: "screenshot" }] } },
			complete("failure", "No browser."),
			"Ended.",
			"Second done.",
		]);
		await say("second");
		await until(() => telegram.sent().includes("Second done."));

		for (const tool of ["browser_snapshot", "browser_act", "computer_action"])
			expect((await toolResults(tool))[0]).toBe(
				"Browser session not found. Use a session_id that manage_browsers created.",
			);
		expect(kernel.scripts).toEqual([]);
		expect(kernel.computer).toEqual([]);
	});
});
describe("browser images", () => {
	it("saves a masked viewport image to R2, and run_browser hands its reference to the coordinator", async () => {
		await script(session.userId, [
			delegate(),
			create(),
			capture({ label: "Example page", source: "viewport" }),
			{ tool: "complete_browser_task", args: { status: "success", message: "Captured.", images: [IMAGE] } },
			"Finished.",
			"Here it is.",
		]);
		await say("photo of example.com");
		await until(() => telegram.sent().includes("Here it is."));

		const [saved] = await toolResults("capture_browser_image");
		const id = /i[0-9a-f]{32}/.exec(saved ?? "")?.[0] ?? "";
		expect(saved).toBe(
			`Saved ![Example page](/artifacts/${id}) as image/png, 1 KB. Pass ${id} in complete_browser_task images.`,
		);
		expect(kernelSequence()).toEqual(["maskAdd", "screenshot", "maskRemove"]);
		const object = await env.FILES.get(`browser-images/${id}`);
		expect(new Uint8Array((await object?.arrayBuffer()) ?? new ArrayBuffer(0))).toEqual(
			Uint8Array.from(atob(PNG_BASE64), (char) => char.charCodeAt(0)),
		);
		const [row] = await withDb(session.userId, (db) =>
			db.all<{ label: string; source: string; byte_size: number; sha256: string }>(
				"SELECT label, source, byte_size, sha256 FROM browser_images",
			),
		);
		expect(row).toMatchObject({
			label: "Example page",
			source: "viewport",
			sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
		});
		const [result] = await toolResults("run_browser");
		expect(result).toContain(
			`images (put each line in your reply where the owner should see it):\n![Example page](/artifacts/${id})`,
		);
	});

	it("captures an element and a page picture through the image script, masking only the screenshot", async () => {
		kernel.onExecute((code) => {
			const call = scriptCall(code);
			return call.input.source === "element"
				? {
						value: { found: true, status: 200, mediaType: "image/png", data: PNG_BASE64 },
						url: "https://shop.example/",
					}
				: {
						value: { found: true, status: 200, mediaType: "image/jpeg", data: btoa("jpeg") },
						url: "https://shop.example/",
					};
		});
		await runWorker(
			[
				capture({ label: "Card", source: "element" }),
				capture({ label: "Card", source: "element", ref: "e4" }),
				capture({ label: "Product", source: "image_resource", ref: "e7" }),
			],
			"Captured.",
		);

		const results = await toolResults("capture_browser_image");
		expect(results[0]).toBe("source element needs a ref from browser_snapshot.");
		expect(results[1]).toContain("as image/png");
		expect(results[2]).toContain("as image/jpeg");
		expect(kernelSequence()).toEqual(["image", "image"]);
		const inputs = kernel.scripts
			.map((call) => scriptCall(call.code))
			.filter((call) => call.name === "image");
		expect(inputs.map((call) => call.input)).toEqual([
			{ source: "element", ref: "e4", maxSide: 10_000 },
			{ source: "image_resource", ref: "e7", maxSide: 10_000 },
		]);
	});

	it("refuses an image that is not PNG, JPEG, WebP or GIF, and stores nothing", async () => {
		kernel.onExecute(() => ({
			value: { found: true, status: 200, mediaType: "image/svg+xml", data: btoa("<svg/>") },
			url: "https://shop.example/",
		}));
		await runWorker([capture({ label: "Logo", source: "image_resource", ref: "e2" })], "No.");

		expect((await toolResults("capture_browser_image"))[0]).toBe(
			"The image is image/svg+xml. Only PNG, JPEG, WebP and GIF are saved.",
		);
		expect(await withDb(session.userId, (db) => db.all("SELECT id FROM browser_images"))).toEqual([]);
	});

	it("stores one object and one row when a capture is saved again under its id", async () => {
		const [id] = await seedImages(1);
		await withDb(session.userId, (db) =>
			saveImage(
				db,
				env.FILES,
				{ id: id ?? "", taskId: "bseed", label: "Photo 1", source: "viewport", mediaType: "image/png" },
				new Uint8Array([0]),
				1,
			),
		);

		expect(
			(await env.FILES.list({ prefix: `browser-images/${id}` })).objects.map((object) => object.key),
		).toEqual([`browser-images/${id}`]);
		const rows = await withDb(session.userId, (db) => db.all("SELECT id FROM browser_images"));
		expect(rows).toHaveLength(1);
	});

	it("serves an image only to the owner's session", async () => {
		const [id] = await seedImages(1);

		expect((await SELF.fetch(`${ORIGIN}/api/artifacts/${id}`)).status).toBe(401);
		const served = await SELF.fetch(`${ORIGIN}/api/artifacts/${id}`, { headers: { Cookie: session.cookie } });
		expect(served.status).toBe(200);
		expect(served.headers.get("Content-Type")).toBe("image/png");
		expect(served.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(new Uint8Array(await served.arrayBuffer())).toEqual(new Uint8Array([0]));
		const unknown = await SELF.fetch(`${ORIGIN}/api/artifacts/i${"f".repeat(32)}`, {
			headers: { Cookie: session.cookie },
		});
		expect(unknown.status).toBe(404);
	});

	it("sends a Telegram reply as text without references, then one media group of at most 4 known images", async () => {
		const ids = await seedImages(5);
		const references = [...ids, `i${"f".repeat(32)}`].map(
			(id, index) => `![Photo ${index + 1}](/artifacts/${id})`,
		);
		await script(session.userId, [`Here are the photos.\n${references.join("\n")}`]);
		const before = telegram.sent().length;
		await say("show me");
		await until(() => telegram.calls.some((call) => call.method === "sendMediaGroup"));

		expect(telegram.sent().slice(before)).toEqual(["Here are the photos."]);
		const groups = telegram.calls.filter((call) => call.method === "sendMediaGroup");
		expect(groups).toHaveLength(1);
		const body = groups[0]?.body ?? {};
		expect(JSON.parse(String(body.media))).toEqual(
			[0, 1, 2, 3].map((index) => ({
				type: "photo",
				media: `attach://photo${index}`,
				caption: `Photo ${index + 1}`,
			})),
		);
		expect(body.photo0).toEqual({ type: "image/png", size: 1 });
		expect(body.photo4).toBeUndefined();
	});

	it("sends one referenced image as a photo with its label", async () => {
		const [id] = await seedImages(1);
		await script(session.userId, [`![Photo 1](/artifacts/${id})`]);
		const before = telegram.sent().length;
		await say("show me");
		await until(() => telegram.calls.some((call) => call.method === "sendPhoto"));

		expect(telegram.sent().slice(before)).toEqual([]);
		const photo = telegram.calls.find((call) => call.method === "sendPhoto");
		expect(photo?.body).toMatchObject({ caption: "Photo 1", photo: { type: "image/png", size: 1 } });
	});
});
