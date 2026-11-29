import { arr, bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { KernelBrowser, KernelResult } from "../../integrations/kernel";
import { taskImageIds } from "../browser/images";
import { closeSession, openSessions, openWriter, recordSession } from "../browser/sessions";
import { addDomain, completeTask, taskForConversation } from "../browser/tasks";
import {
	type BrowserDeps,
	closedIfGone,
	kernelFailure,
	notAWorker,
	type Owned,
	origin,
	ownedBy,
	RESULT_LIMIT,
	sessionFor,
	sessionId,
} from "./browser-shared";
import { appTool } from "./manifest";
import { text } from "./result";
import { untrusted } from "./untrusted";

const TIMEOUT_FLOOR_SECONDS = 900;

const nextActions = (id: string) =>
	[
		`Use playwright_execute with session_id "${id}" for inspection and interaction.`,
		`Use manage_browsers with action "delete" and session_id "${id}" when finished.`,
	].join("\n");

const FILLED_SESSION =
	"A vault secret was filled in this browser, so playwright_execute is off for it. Use browser_snapshot, browser_act and the other browser tools, or delete it and create a new browser.";

async function described(deps: BrowserDeps, owned: Owned, found: KernelResult<KernelBrowser>) {
	if (!found.ok) return kernelFailure(await closedIfGone(deps, owned.session.id, found));
	if (found.value.deleted) await closeSession(deps.db, owned.session.id, deps.now());
	return text(
		`Browser "${owned.session.id}" is ${found.value.deleted ? "deleted" : "active"} and ${owned.session.writer ? "writable" : "read-only"}.`,
	);
}

export function lifecycleTools(deps: BrowserDeps) {
	const manage = appTool({
		name: "manage_browsers",
		modes: ["browser"],
		risk: "audit",
		executionMode: "sequential",
		description:
			'Manage browsers on the owner\'s persistent profile. Create read-only browsers by default. Immediately before a login, create one with save_changes: true, then delete it after sign-in so the profile saves. Only one writer may exist. "list" and "get" inspect this task\'s browsers. "update" resizes a browser to viewport_width by viewport_height.',
		parameters: obj({
			action: oneOf(["create", "update", "list", "get", "delete"]),
			save_changes: opt(bool()),
			session_id: opt(sessionId),
			start_url: opt(str({ maxLength: 2000 })),
			timeout_seconds: opt(int({ minimum: TIMEOUT_FLOOR_SECONDS, maximum: 259_200 })),
			viewport_width: opt(int({ minimum: 1 })),
			viewport_height: opt(int({ minimum: 1 })),
		}),
		async execute(args, api) {
			const task = await taskForConversation(deps.db, api.conversationId);
			if (task === undefined) return notAWorker();
			if ((args.viewport_width === undefined) !== (args.viewport_height === undefined))
				return text("Give viewport_width and viewport_height together.", true);
			const viewport =
				args.viewport_width !== undefined && args.viewport_height !== undefined
					? { width: args.viewport_width, height: args.viewport_height }
					: undefined;
			if (args.action === "create") {
				if (
					args.start_url !== undefined &&
					(!URL.canParse(args.start_url) || !/^https?:$/.test(new URL(args.start_url).protocol))
				)
					return text("start_url must be an http or https URL.", true);
				const writer = args.save_changes === true;
				if (writer) {
					const open = await openWriter(deps.db);
					if (open !== undefined) {
						const live = await deps.browsers.get(open.id);
						if (!live.ok && live.error !== "not_found") return kernelFailure(live);
						if (live.ok && !live.value.deleted)
							return text(
								`Browser ${open.id} is already saving login state to the profile. Only one writer may exist. Retry after it is deleted.`,
								true,
							);
						await closeSession(deps.db, open.id, deps.now());
					}
					const active = await deps.browsers.activeWriter(deps.browserProfile);
					if (!active.ok) return kernelFailure(active);
					if (active.value !== null)
						return text(
							`Browser ${active.value} is already saving login state to the profile. Only one writer may exist. Retry after it finishes.`,
							true,
						);
				}
				const created = await deps.browsers.create({
					profile: deps.browserProfile,
					saveChanges: writer,
					timeoutSeconds: args.timeout_seconds ?? TIMEOUT_FLOOR_SECONDS,
					...(args.start_url === undefined ? {} : { startUrl: args.start_url }),
					...(viewport === undefined ? {} : { viewport }),
				});
				if (!created.ok) return kernelFailure(created);
				const id = created.value.sessionId;
				if (!(await recordSession(deps.db, { id, taskId: task.id, writer }, deps.now()))) {
					await deps.browsers.delete(id);
					return text("Another browser started saving login state first. Only one writer may exist.", true);
				}
				await addDomain(deps.db, task.id, args.start_url);
				return text(
					`Created ${writer ? "a writable" : "a read-only"} browser with session_id "${id}".\n${nextActions(id)}`,
				);
			}
			if (args.action === "list") {
				const sessions = await openSessions(deps.db, task.id);
				if (sessions.length === 0) return text("This task has no open browsers.");
				return text(
					sessions.map((session) => `${session.id} ${session.writer ? "writable" : "read-only"}`).join("\n"),
				);
			}
			if (args.session_id === undefined) return text(`${args.action} needs a session_id.`, true);
			const owned = await ownedBy(deps, task, args.session_id);
			if ("error" in owned) return owned.error;
			switch (args.action) {
				case "get":
					return described(deps, owned, await deps.browsers.get(owned.session.id));
				case "update":
					if (viewport === undefined) return text("update needs viewport_width and viewport_height.", true);
					return described(deps, owned, await deps.browsers.resize(owned.session.id, viewport));
				case "delete": {
					const deleted = await deps.browsers.delete(owned.session.id);
					if (!deleted.ok) return kernelFailure(deleted);
					await closeSession(deps.db, owned.session.id, deps.now());
					return text(
						owned.session.writer
							? "Deleted the writable browser. Its login state is saved to the profile."
							: "Deleted the browser.",
					);
				}
			}
		},
	});

	const execute = appTool({
		name: "playwright_execute",
		modes: ["browser"],
		risk: "audit",
		description:
			"Run a Playwright script in a browser. The code is the body of an async function with page, context and browser in scope; return a compact JSON value. One bounded script per page state: inspect, act, verify, return.",
		parameters: obj({
			session_id: sessionId,
			code: str({ minLength: 1, maxLength: 20_000 }),
			timeout_sec: opt(int({ minimum: 1, maximum: 20, description: "Default 20." })),
		}),
		async execute(args, api) {
			const owned = await sessionFor(deps, api, args.session_id);
			if ("error" in owned) return owned.error;
			if (owned.session.vaultFilled) return text(FILLED_SESSION, true);
			const executed = await deps.browsers.execute(owned.session.id, args.code, args.timeout_sec ?? 20);
			if (!executed.ok) return kernelFailure(await closedIfGone(deps, owned.session.id, executed));
			if (!executed.value.success)
				return text(`The script failed.\n${untrusted("browser", executed.value.error, RESULT_LIMIT)}`, true);
			const { url, value } = executed.value;
			await addDomain(deps.db, owned.task.id, url);
			const shown = typeof value === "string" ? value : (JSON.stringify(value) ?? "null");
			return text(untrusted(origin(url), shown, RESULT_LIMIT));
		},
	});

	const approval = appTool({
		name: "request_approval",
		modes: ["browser"],
		risk: "approve",
		description:
			"Ask the owner to approve a consequential action before you take it: a purchase, a message to another person, a destructive change, or anything else that cannot be undone. Waits for the owner's tap. Act only after it returns approved, and only within the terms it names.",
		parameters: obj({
			site: str({ minLength: 1, maxLength: 200, description: "The site, such as shop.example.com." }),
			action: str({ minLength: 1, maxLength: 200, description: "What you will do, such as Place order." }),
			details: str({
				minLength: 1,
				maxLength: 4000,
				description: "The exact terms. For a purchase: merchant, item, quantity, option and total.",
			}),
			total: opt(str({ maxLength: 60, description: "For a purchase, the total with its currency." })),
		}),
		async execute(args) {
			const terms = [
				`site: ${args.site}`,
				`action: ${args.action}`,
				`details: ${args.details}`,
				...(args.total === undefined ? [] : [`total: ${args.total} or lower`]),
			].join("\n");
			return text(`The owner approved this action. Go ahead within exactly these terms:\n${terms}`);
		},
	});

	const complete = appTool({
		name: "complete_browser_task",
		modes: ["browser"],
		risk: "none",
		description:
			"Finish the assignment with its result for the coordinator, then end your turn. status success only for an achieved and verified outcome; failure for a blocker, a denial, or anything incomplete.",
		parameters: obj({
			status: oneOf(["success", "failure"]),
			message: str({ minLength: 1, maxLength: 4000 }),
			images: arr(str(), { maxItems: 4, description: "Ids from capture_browser_image, at most 4." }),
		}),
		replay: "safe",
		async execute(args, api) {
			const task = await taskForConversation(deps.db, api.conversationId);
			if (task === undefined) return notAWorker();
			const known = await taskImageIds(deps.db, task.id);
			const unknown = args.images.filter((id) => !known.has(id));
			if (unknown.length > 0)
				return text(`These image ids are not from capture_browser_image: ${unknown.join(", ")}.`, true);
			const recorded = await completeTask(
				deps.db,
				task.id,
				{ status: args.status, message: args.message.trim(), images: args.images },
				deps.now(),
			);
			if (!recorded) return text("This assignment already has a result. End your turn.");
			return text("Recorded. End your turn now with one short line.");
		},
	});

	return { manage, execute, approval, complete };
}
