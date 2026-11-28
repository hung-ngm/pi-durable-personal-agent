import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolExecutionApi, ToolExecutionResult } from "@earendil-works/pi-durable";
import {
	arr,
	bool,
	compile,
	int,
	lit,
	num,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	union,
	unknown,
} from "@earendil-works/pi-schema";
import type {
	ComputerAction,
	Executed,
	KernelResult,
	Region,
	Screenshot,
	ScriptName,
} from "../../integrations/kernel";
import { IMAGE_TYPES, type ImageSource, imageReference, MAX_IMAGE_BYTES, saveImage } from "../browser/images";
import { closeSession, openSessions, openWriter, ownedSession, recordSession } from "../browser/sessions";
import { findInSnapshot, interactive, limitDepth, REF_PATTERN, subtree } from "../browser/snapshot";
import { addDomain, completeTask, taskForConversation } from "../browser/tasks";
import type { AgentDeps } from "../harness";
import { canonicalOrigin, NAME_PATTERN } from "../vault/parse";
import { handle, type VaultPayload } from "../vault/types";
import { appTool } from "./manifest";
import { text } from "./result";
import { untrusted } from "./untrusted";

export type BrowserDeps = Pick<AgentDeps, "db" | "now" | "browsers" | "browserProfile" | "vault" | "files">;

const TIMEOUT_FLOOR_SECONDS = 900;
const RESULT_LIMIT = 12_000;

const KERNEL_FAILURE = {
	not_found: "Kernel has no such browser. Create a new one.",
	conflict: "Kernel refused the request because of a conflict.",
	rate_limited: "Kernel is rate limiting requests. Wait a moment and try again.",
	failed: "The Kernel request failed",
} as const;

type KernelFailure = KernelResult<unknown> & { ok: false };

const failureMessage = (result: KernelFailure) =>
	result.error === "failed" ? `${KERNEL_FAILURE.failed}: ${result.detail}.` : KERNEL_FAILURE[result.error];

const kernelFailure = (result: KernelFailure) => text(failureMessage(result), true);

const NOT_A_WORKER = "Only the browser worker can use this tool.";

async function workerTask(deps: BrowserDeps, api: ToolExecutionApi) {
	return taskForConversation(deps.db, api.conversationId);
}

async function sessionFor(deps: BrowserDeps, api: ToolExecutionApi, sessionId: string | undefined) {
	const task = await workerTask(deps, api);
	if (task === undefined) return { error: text(NOT_A_WORKER, true) } as const;
	if (sessionId === undefined) return { error: text("session_id is required.", true) } as const;
	const session = await ownedSession(deps.db, task.id, sessionId);
	if (session === undefined)
		return {
			error: text("Browser session not found. Use a session_id that manage_browsers created.", true),
		} as const;
	return { task, session } as const;
}

function wrapped(code: string): string {
	return `const value = await (async () => {\n${code}\n})();\nreturn { value: value === undefined ? null : value, url: page.url() };`;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const stringField = (value: Record<string, unknown>, key: string) =>
	typeof value[key] === "string" ? value[key] : undefined;

function scriptResult(executed: Executed): { url?: string; value: unknown } {
	const result = executed.success ? executed.result : null;
	const url = isRecord(result) ? stringField(result, "url") : undefined;
	return {
		...(url === undefined ? {} : { url }),
		value: isRecord(result) && "value" in result ? result.value : result,
	};
}

function scriptOutput(executed: Executed): { url?: string; text: string; failed: boolean } {
	if (!executed.success) return { text: executed.error, failed: true };
	const { value, ...rest } = scriptResult(executed);
	return {
		...rest,
		text: typeof value === "string" ? value : (JSON.stringify(value) ?? "null"),
		failed: false,
	};
}

const origin = (url: string | undefined) =>
	url !== undefined && URL.canParse(url) ? new URL(url).origin : "browser";

const nextActions = (sessionId: string) =>
	[
		`Use playwright_execute with session_id "${sessionId}" for inspection and interaction.`,
		`Use manage_browsers with action "delete" and session_id "${sessionId}" when finished.`,
	].join("\n");

const SNAPSHOT_DEPTH = 15;
const SNAPSHOT_TIMEOUT_SECONDS = 15;
const ACT_BUDGET_MS = 4_500;
const ACT_TIMEOUT_SECONDS = 8;
const ACT_STATE_LIMIT = 4_000;

const staleRef = (ref?: string) =>
	`${ref === undefined ? "A ref" : `Ref ${ref}`} is stale or unknown. Call browser_snapshot again and use a ref from the new snapshot.`;

const cut = (value: string, limit: number) =>
	value.length > limit ? `${value.slice(0, limit)}\n[cut at ${limit} characters]` : value;

const refProperty = (description = 'Element reference from browser_snapshot or browser_find, e.g. "e12".') =>
	str({ minLength: 1, maxLength: 40, description });

const FILTER = oneOf(["all", "interactive"]);

const LEAF = union([
	obj({
		type: lit("text"),
		text: str({
			minLength: 1,
			description: "Case-insensitive, whitespace-normalized accessible-text substring.",
		}),
		exists: opt(bool({ description: "Whether the matching content must exist (default true)." })),
	}),
	obj({
		type: lit("role_name"),
		role: opt(str({ description: "Exact accessibility role, e.g. button or textbox." })),
		name: opt(str({ description: "Exact, case-sensitive accessible name." })),
		exists: opt(bool({ description: "Whether the matching content must exist (default true)." })),
	}),
	obj({
		type: lit("ref"),
		ref: refProperty(),
		value: opt(str({ description: "Exact element value." })),
		checked: opt(union([bool(), lit("mixed")], { description: "Required checkbox/radio state." })),
		selected: opt(bool({ description: "Required selected state." })),
		expanded: opt(bool({ description: "Required expanded state." })),
	}),
	obj({
		type: oneOf(["url", "title"]),
		equals: opt(str({ description: "Exact URL or title." })),
		contains: opt(str({ description: "Case-sensitive URL or title substring." })),
		changed: opt(
			bool({
				description: "Whether the URL or title must differ from the value observed when this wait starts.",
			}),
		),
	}),
]);

const EXPECTATION = union(
	[
		LEAF,
		obj({ all: arr(LEAF, { minItems: 1, description: "Every leaf must match." }) }),
		obj({ any: arr(LEAF, { minItems: 1, description: "At least one leaf must match." }) }),
	],
	{ description: "Semantic condition evaluated from browser observations." },
);

type Leaf = Static<typeof LEAF>;
type Expectation = Static<typeof EXPECTATION>;

const leavesOf = (expectation: Expectation): Leaf[] =>
	"all" in expectation ? expectation.all : "any" in expectation ? expectation.any : [expectation];

function leafProblem(leaf: Leaf): string | undefined {
	switch (leaf.type) {
		case "text":
			return undefined;
		case "role_name":
			return leaf.role === undefined && leaf.name === undefined
				? "A role_name condition needs a role or a name."
				: undefined;
		case "ref":
			if (!REF_PATTERN.test(leaf.ref)) return staleRef(leaf.ref);
			return [leaf.value, leaf.checked, leaf.selected, leaf.expanded].every((state) => state === undefined)
				? "A ref condition needs value, checked, selected or expanded."
				: undefined;
		case "url":
		case "title":
			return leaf.equals === undefined && leaf.contains === undefined && leaf.changed === undefined
				? `A ${leaf.type} condition needs equals, contains or changed.`
				: undefined;
	}
}

const ACT_STEP = union([
	obj({
		type: lit("click"),
		ref: refProperty(),
		button: opt(oneOf(["left", "right", "middle"])),
		num_clicks: opt(int({ minimum: 1, maximum: 3 })),
		modifiers: opt(arr(str(), { maxItems: 4, description: "Modifier keys, such as Shift or Control." })),
	}),
	obj({ type: lit("hover"), ref: refProperty() }),
	obj({
		type: lit("fill"),
		ref: refProperty(),
		value: union([str(), num(), bool()], {
			description: "Value to set. Use a boolean for checkboxes, an option value or label for selects.",
		}),
	}),
	obj({
		type: lit("type"),
		text: str({ maxLength: 4000, description: "Literal text typed at the current focus." }),
	}),
	obj({
		type: lit("key"),
		text: str({ minLength: 1, maxLength: 60, description: 'Key or chord, e.g. "Return", "ctrl+a".' }),
		repeat: opt(int({ minimum: 1, maximum: 20 })),
	}),
	obj({ type: lit("scroll_to"), ref: refProperty() }),
	obj({ type: lit("wait"), ms: opt(int({ minimum: 0, maximum: 4000, description: "Default 500." })) }),
]);

const HOLD_KEYS = opt(
	arr(str(), { maxItems: 4, description: "Modifier keys to hold, such as Ctrl or Shift." }),
);

const COMPUTER_ACTION = union([
	obj({
		type: lit("click_mouse"),
		x: num(),
		y: num(),
		button: opt(oneOf(["left", "right", "middle"])),
		click_type: opt(oneOf(["down", "up", "click"])),
		num_clicks: opt(int({ minimum: 1, maximum: 3 })),
		hold_keys: HOLD_KEYS,
	}),
	obj({ type: lit("move_mouse"), x: num(), y: num(), hold_keys: HOLD_KEYS }),
	obj({
		type: lit("type_text"),
		text: str({ maxLength: 4000 }),
		delay: opt(int({ minimum: 0, maximum: 250, description: "Milliseconds between keystrokes." })),
	}),
	obj({
		type: lit("press_key"),
		keys: arr(str({ minLength: 1 }), {
			minItems: 1,
			maxItems: 10,
			description: 'X11 key names or combinations, such as "Return", "Tab" or "Ctrl+t".',
		}),
		duration: opt(int({ minimum: 0, maximum: 2000, description: "Milliseconds to hold the keys." })),
		hold_keys: HOLD_KEYS,
	}),
	obj({
		type: lit("scroll"),
		x: num(),
		y: num(),
		delta_x: opt(int({ minimum: -50, maximum: 50, description: "Wheel units; positive scrolls right." })),
		delta_y: opt(int({ minimum: -50, maximum: 50, description: "Wheel units; positive scrolls down." })),
		hold_keys: HOLD_KEYS,
	}),
	obj({
		type: lit("drag_mouse"),
		path: arr(arr(num(), { minItems: 2, maxItems: 2 }), {
			minItems: 2,
			maxItems: 50,
			description: "Points [x, y] to drag through.",
		}),
		button: opt(oneOf(["left", "middle", "right"])),
		delay: opt(int({ minimum: 0, maximum: 2000 })),
		steps_per_segment: opt(int({ minimum: 1, maximum: 50 })),
		step_delay_ms: opt(int({ minimum: 0, maximum: 250 })),
		hold_keys: HOLD_KEYS,
	}),
	obj({ type: lit("set_cursor"), hidden: bool() }),
	obj({ type: lit("sleep"), duration_ms: int({ minimum: 0, maximum: 2000 }) }),
	obj({ type: lit("write_clipboard"), text: str({ maxLength: 4000 }) }),
	obj({ type: lit("read_clipboard") }),
	obj({
		type: lit("screenshot"),
		region: opt(
			obj({
				x: int({ minimum: 0 }),
				y: int({ minimum: 0 }),
				width: int({ minimum: 1 }),
				height: int({ minimum: 1 }),
			}),
		),
	}),
	obj({ type: lit("get_mouse_position") }),
]);

type ComputerArgs = Static<typeof COMPUTER_ACTION>;

function batchAction(action: ComputerArgs): ComputerAction | undefined {
	switch (action.type) {
		case "click_mouse": {
			const { type, ...rest } = action;
			return { type, click_mouse: rest };
		}
		case "move_mouse": {
			const { type, ...rest } = action;
			return { type, move_mouse: rest };
		}
		case "type_text": {
			const { type, ...rest } = action;
			return { type, type_text: rest };
		}
		case "press_key": {
			const { type, ...rest } = action;
			return { type, press_key: rest };
		}
		case "scroll": {
			const { type, ...rest } = action;
			return { type, scroll: rest };
		}
		case "drag_mouse": {
			const { type, ...rest } = action;
			return { type, drag_mouse: rest };
		}
		case "set_cursor": {
			const { type, ...rest } = action;
			return { type, set_cursor: rest };
		}
		case "sleep": {
			const { type, ...rest } = action;
			return { type, sleep: rest };
		}
		case "write_clipboard":
		case "read_clipboard":
		case "screenshot":
		case "get_mouse_position":
			return undefined;
	}
}

const MASK_TIMEOUT_SECONDS = 10;

async function masked<T>(
	deps: BrowserDeps,
	sessionId: string,
	capture: () => Promise<KernelResult<T>>,
): Promise<KernelResult<T>> {
	const added = await deps.browsers.script(sessionId, "maskAdd", {}, MASK_TIMEOUT_SECONDS);
	if (!added.ok) return added;
	if (!added.value.success) return { ok: false, error: "failed", detail: "the screenshot mask failed" };
	try {
		return await capture();
	} finally {
		await deps.browsers.script(sessionId, "maskRemove", {}, MASK_TIMEOUT_SECONDS);
	}
}

const captureScreenshot = (
	deps: BrowserDeps,
	sessionId: string,
	region: Region | undefined,
): Promise<KernelResult<Screenshot>> =>
	masked(deps, sessionId, () => deps.browsers.screenshot(sessionId, region));

function present(snapshot: string, filter: "all" | "interactive", depth: number | undefined): string {
	if (filter === "interactive")
		return interactive(depth === undefined ? snapshot : limitDepth(snapshot, depth));
	return limitDepth(snapshot, depth ?? SNAPSHOT_DEPTH);
}

type Owned = { task: { id: string }; session: { id: string } };

type ScriptRun =
	| { kind: "kernel"; failure: KernelFailure }
	| { kind: "failed"; error: string }
	| { kind: "ok"; url: string | undefined; origin: string; value: Record<string, unknown> };

async function runScript(
	deps: BrowserDeps,
	owned: Owned,
	name: ScriptName,
	input: JsonValue,
	timeoutSeconds: number,
	mask = false,
): Promise<ScriptRun> {
	const run = () => deps.browsers.script(owned.session.id, name, input, timeoutSeconds);
	const executed = await (mask ? masked(deps, owned.session.id, run) : run());
	if (!executed.ok) {
		if (executed.error === "not_found") await closeSession(deps.db, owned.session.id, deps.now());
		return { kind: "kernel", failure: executed };
	}
	if (!executed.value.success) return { kind: "failed", error: executed.value.error };
	const { url, value } = scriptResult(executed.value);
	await addDomain(deps.db, owned.task.id, url);
	if (!isRecord(value)) return { kind: "failed", error: "The script returned no result." };
	return { kind: "ok", url, origin: origin(url), value };
}

function runFailure(run: ScriptRun & { kind: "kernel" | "failed" }): ToolExecutionResult {
	return run.kind === "kernel"
		? kernelFailure(run.failure)
		: text(`The script failed.\n${untrusted("browser", run.error, RESULT_LIMIT)}`, true);
}

const UNEXPECTED = text("Kernel returned an unexpected result. Call browser_snapshot again.", true);

function pageSnapshot(run: ScriptRun & { kind: "ok" }) {
	const title = stringField(run.value, "title");
	const snapshot = stringField(run.value, "snapshot");
	return title === undefined || snapshot === undefined ? undefined : { title, snapshot };
}

function actReport(
	run: ScriptRun & { kind: "ok" },
	total: number,
	successor: { filter: "all" | "interactive"; depth: number | undefined },
): ToolExecutionResult {
	const steps = Array.isArray(run.value.steps) ? run.value.steps.filter(isRecord) : [];
	const dispatched = steps.filter((step) => step.outcome === "dispatched").length;
	const boundary = stringField(run.value, "boundary");
	const detail = stringField(run.value, "detail");
	const status =
		dispatched === 0
			? "not_dispatched"
			: boundary === "action_failed" || boundary === "timeout"
				? "uncertain"
				: "dispatched";
	const lines = [`browser_act: ${status}`, `dispatched_steps: ${dispatched} of ${total}`];
	if (boundary !== undefined) lines.push(`boundary: ${boundary}`);
	if (boundary === "stale_ref")
		lines.push(staleRef(detail !== undefined && REF_PATTERN.test(detail) ? detail : undefined));
	const page: string[] = [];
	for (const step of steps)
		if (step.outcome === "failed")
			page.push(
				`step ${typeof step.index === "number" ? step.index + 1 : "?"} ${stringField(step, "type") ?? ""} failed: ${stringField(step, "error") ?? "unknown error"}`,
			);
	if (boundary === "dialog" && detail !== undefined) page.push(`dialog, dismissed: ${detail}`);
	const next = isRecord(run.value.successor) ? run.value.successor : {};
	const title = stringField(next, "title");
	const snapshot = stringField(next, "snapshot");
	if (title === undefined || snapshot === undefined)
		page.push(`successor unavailable: ${stringField(next, "error") ?? "no state"}. Call browser_snapshot.`);
	else
		page.push(
			`successor: ${title} (${run.url ?? "unknown URL"})`,
			"current state:",
			cut(present(snapshot, successor.filter, successor.depth), ACT_STATE_LIMIT),
		);
	return text(
		[...lines, untrusted(run.origin, page.join("\n"), RESULT_LIMIT)].join("\n"),
		status === "not_dispatched",
	);
}

const sessionId = str({ minLength: 1, description: "A session_id from manage_browsers." });

const FILL_TIMEOUT_SECONDS = 10;

const FILL_ROLES = [
	"username",
	"password",
	"cc-name",
	"cc-number",
	"cc-exp",
	"cc-exp-month",
	"cc-exp-year",
	"cc-csc",
	"postal-code",
	"value",
] as const;

const FillRoleSchema = oneOf(FILL_ROLES);

type FillRole = Static<typeof FillRoleSchema>;

const isFillRole = compile(FillRoleSchema).check;

const ProbeSchema = compile(
	obj(
		{
			origin: str(),
			frame: obj({ index: num(), url: str() }, { open: true }),
			roles: arr(unknown()),
		},
		{ open: true },
	),
);

function probeOf(value: unknown) {
	if (!ProbeSchema.check(value)) return undefined;
	const roles = value.roles.filter(isFillRole);
	if (roles.length === 0) return undefined;
	return { origin: value.origin, frame: { index: value.frame.index, url: value.frame.url }, roles };
}

function fillValues(payload: VaultPayload): Partial<Record<FillRole, string>> {
	switch (payload.kind) {
		case "login":
			return { username: payload.username, password: payload.password };
		case "note":
			return { value: payload.value };
		case "card": {
			const month = String(payload.expMonth).padStart(2, "0");
			const year = String(payload.expYear);
			return {
				"cc-name": payload.holder,
				"cc-number": payload.number,
				"cc-exp": `${month}/${year.slice(-2)}`,
				"cc-exp-month": month,
				"cc-exp-year": year,
				"cc-csc": payload.code,
				"postal-code": payload.postalCode,
			};
		}
	}
}

const vaultName = (value: string) => /^\{\{vault:(.*)\}\}$/.exec(value.trim())?.[1] ?? value.trim();

const WRITER_NEEDED =
	'A login needs a writable browser. Create one with manage_browsers action "create" and save_changes: true at this page, focus the username or password field there, then call fill_from_vault again.';

const NO_FOCUS =
	"No form field has focus. Focus the username, password or card field, for example with a browser_act click, then call fill_from_vault again.";

const PAGE_CHANGED =
	"The page changed between finding the fields and filling them, so nothing was written. Focus the field again, then call fill_from_vault again.";

const FILLED_SESSION =
	"A vault secret was filled in this browser, so playwright_execute is off for it. Use browser_snapshot, browser_act and the other browser tools, or delete it and create a new browser.";

async function vaultFilled(deps: BrowserDeps, sessionId: string): Promise<boolean> {
	const row = await deps.db.get<{ found: number }>(
		"SELECT 1 AS found FROM audit WHERE action = 'fill_from_vault' AND json_extract(detail, '$.session_id') = ? LIMIT 1",
		sessionId,
	);
	return row !== undefined;
}

const FILL_FAILED = "The fill did not complete. Call browser_snapshot to see the form, then try again.";

function fillReport(fields: {
	kind: string;
	origin: string;
	filledClaims: readonly string[];
	success: boolean;
}) {
	return text(
		[
			`kind: ${fields.kind}`,
			`origin: ${fields.origin}`,
			`filledClaims: ${fields.filledClaims.length === 0 ? "none" : fields.filledClaims.join(", ")}`,
			`success: ${fields.success}`,
		].join("\n"),
		!fields.success,
	);
}

function vaultTool(deps: BrowserDeps) {
	return appTool({
		name: "fill_from_vault",
		modes: ["browser"],
		risk: "audit",
		executionMode: "sequential",
		description:
			"Fill a vault secret into the form that holds the focused field. Focus the username, password or card field first. A login needs a browser created with save_changes: true. Returns the kind, the frame origin, the filled fields and success, never a value.",
		parameters: obj({
			session_id: sessionId,
			handle: str({
				minLength: 1,
				maxLength: 60,
				description: "A handle from vault_list, such as {{vault:github}}.",
			}),
		}),
		async execute(args, api) {
			const owned = await sessionFor(deps, api, args.session_id);
			if ("error" in owned) return owned.error;
			const name = vaultName(args.handle);
			const item = NAME_PATTERN.test(name)
				? (await deps.vault.list()).find((candidate) => candidate.name === name)
				: undefined;
			if (item === undefined) return text("That handle names no vault secret. Call vault_list.", true);
			if (item.kind === "login" && !owned.session.writer) return text(WRITER_NEEDED, true);
			const probe = await runScript(deps, owned, "probe", { kind: item.kind }, FILL_TIMEOUT_SECONDS);
			if (probe.kind !== "ok") return runFailure(probe);
			const status = stringField(probe.value, "status");
			if (status === "no_focus") return text(NO_FOCUS, true);
			if (status === "no_fields")
				return text(`The focused form has no field for a ${item.kind}. Nothing was filled.`, true);
			const found = probeOf(probe.value);
			if (status !== "ok" || found === undefined) return UNEXPECTED;
			const origin = canonicalOrigin(found.origin);
			if (origin === null)
				return text("The focused field is in a frame without an https origin. Nothing was filled.", true);
			const opened = await deps.vault.openSecret(item.name, { kind: "browser", origin });
			if (!opened.ok) return text(`${opened.error} Nothing was filled.`, true);
			const all = fillValues(opened.payload);
			const values = Object.fromEntries(
				found.roles.flatMap((role) => {
					const value = all[role];
					return value === undefined || value === "" ? [] : [[role, value]];
				}),
			);
			if (Object.keys(values).length === 0)
				return text(`${handle(item.name)} has no value for the focused fields. Nothing was filled.`, true);
			const fill = await runScript(
				deps,
				owned,
				"fill",
				{ kind: item.kind, origin, frame: found.frame, values },
				FILL_TIMEOUT_SECONDS,
			);
			if (fill.kind === "kernel") return kernelFailure(fill.failure);
			if (fill.kind === "failed") return text(FILL_FAILED, true);
			if (fill.value.reason === "origin")
				return text(`The frame left ${origin} before the fill. Nothing was written.`, true);
			if (fill.value.reason === "frame") return text(PAGE_CHANGED, true);
			const filledClaims = Array.isArray(fill.value.filledClaims)
				? fill.value.filledClaims.filter(isFillRole).filter((role) => role in values)
				: [];
			const success = fill.value.success === true && filledClaims.length > 0;
			return fillReport({ kind: item.kind, origin, filledClaims, success });
		},
	});
}

const IMAGE_TIMEOUT_SECONDS = 60;

const TELEGRAM_PHOTO_SIDES = 10_000;

const SOURCE = oneOf(["viewport", "full_page", "element", "image_resource"]);

type Captured = { error: ToolExecutionResult } | { mediaType: string; bytes: Uint8Array };

function decoded(data: string): Uint8Array {
	const binary = atob(data);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
	return bytes;
}

async function captureImage(
	deps: BrowserDeps,
	owned: Owned,
	source: ImageSource,
	ref: string | undefined,
): Promise<Captured> {
	if (source === "viewport") {
		const shot = await captureScreenshot(deps, owned.session.id, undefined);
		if (!shot.ok) return { error: kernelFailure(shot) };
		return { mediaType: shot.value.mimeType, bytes: decoded(shot.value.data) };
	}
	const run = await runScript(
		deps,
		owned,
		"image",
		{ source, ref: ref ?? null, maxSide: TELEGRAM_PHOTO_SIDES },
		IMAGE_TIMEOUT_SECONDS,
		source !== "image_resource",
	);
	if (run.kind !== "ok") return { error: runFailure(run) };
	if (run.value.found === false) return { error: text(staleRef(ref), true) };
	if (run.value.image === false)
		return {
			error: text("That element holds no http or https image. Snapshot again and pick an img.", true),
		};
	const status = run.value.status;
	if (typeof status === "number" && (status < 200 || status > 299))
		return { error: text(`The image download returned HTTP ${status}.`, true) };
	const data = stringField(run.value, "data");
	const mediaType = stringField(run.value, "mediaType");
	if (data === undefined || mediaType === undefined) return { error: UNEXPECTED };
	return { mediaType, bytes: decoded(data) };
}

function imageTool(deps: BrowserDeps) {
	return appTool({
		name: "capture_browser_image",
		modes: ["browser"],
		risk: "none",
		description:
			"Save an image for the owner: the viewport, the full page, an element by ref, or image_resource, the picture under a ref downloaded with the page's cookies. Returns an image id to pass in complete_browser_task images.",
		parameters: obj({
			session_id: sessionId,
			label: str({ minLength: 1, maxLength: 100, description: "A short caption the owner sees." }),
			source: SOURCE,
			ref: opt(refProperty("The element for source element or image_resource.")),
		}),
		replay: "safe",
		async execute(args, api, context) {
			const owned = await sessionFor(deps, api, args.session_id);
			if ("error" in owned) return owned.error;
			if ((args.source === "element" || args.source === "image_resource") && args.ref === undefined)
				return text(`source ${args.source} needs a ref from browser_snapshot or browser_find.`, true);
			if (args.ref !== undefined && !REF_PATTERN.test(args.ref)) return text(staleRef(args.ref), true);
			const id = await api.memo("image.id", `i${crypto.randomUUID().replaceAll("-", "")}`, context);
			const captured = await captureImage(deps, owned, args.source, args.ref);
			if ("error" in captured) return captured.error;
			if (!IMAGE_TYPES.has(captured.mediaType))
				return text(
					`The image is ${captured.mediaType || "of no known type"}. Only PNG, JPEG, WebP and GIF are saved.`,
					true,
				);
			if (captured.bytes.byteLength > MAX_IMAGE_BYTES)
				return text("The image is over 10 MB. Capture the viewport or an element instead.", true);
			const label = args.label.trim();
			await saveImage(
				deps.db,
				deps.files,
				{ id, taskId: owned.task.id, label, source: args.source, mediaType: captured.mediaType },
				captured.bytes,
				deps.now(),
			);
			return text(
				`Saved ${imageReference({ id, label })} as ${captured.mediaType}, ${Math.ceil(captured.bytes.byteLength / 1024)} KB. Pass ${id} in complete_browser_task images.`,
			);
		},
	});
}

function refTools(deps: BrowserDeps) {
	return [
		appTool({
			name: "browser_snapshot",
			modes: ["browser"],
			risk: "none",
			description:
				"Return an accessibility snapshot of the page with element refs. Re-snapshot after navigation or when a ref is stale.",
			parameters: obj({
				session_id: sessionId,
				filter: opt(FILTER),
				ref: opt(refProperty("Restrict the snapshot to the subtree rooted at this element reference.")),
				depth: opt(int({ minimum: 1, maximum: 50, description: "Maximum tree depth (default 15)." })),
			}),
			async execute(args, api) {
				const owned = await sessionFor(deps, api, args.session_id);
				if ("error" in owned) return owned.error;
				if (args.ref !== undefined && !REF_PATTERN.test(args.ref)) return text(staleRef(args.ref), true);
				const run = await runScript(deps, owned, "snapshot", {}, SNAPSHOT_TIMEOUT_SECONDS);
				if (run.kind !== "ok") return runFailure(run);
				const page = pageSnapshot(run);
				if (page === undefined) return UNEXPECTED;
				const scoped = args.ref === undefined ? page.snapshot : subtree(page.snapshot, args.ref);
				if (scoped === undefined) return text(staleRef(args.ref), true);
				const shown = present(scoped, args.filter ?? "all", args.depth);
				return text(
					untrusted(run.origin, `title: ${page.title}\nurl: ${run.url ?? ""}\n\n${shown}`, RESULT_LIMIT),
				);
			},
		}),
		appTool({
			name: "browser_text",
			modes: ["browser"],
			risk: "none",
			description: "Return the visible text of the page, or of one element when ref is given.",
			parameters: obj({
				session_id: sessionId,
				ref: opt(refProperty("Read only this element's text.")),
			}),
			async execute(args, api) {
				const owned = await sessionFor(deps, api, args.session_id);
				if ("error" in owned) return owned.error;
				if (args.ref !== undefined && !REF_PATTERN.test(args.ref)) return text(staleRef(args.ref), true);
				const run = await runScript(deps, owned, "text", { ref: args.ref ?? null }, SNAPSHOT_TIMEOUT_SECONDS);
				if (run.kind !== "ok") return runFailure(run);
				if (run.value.found === false) return text(staleRef(args.ref), true);
				const body = stringField(run.value, "text");
				if (body === undefined) return UNEXPECTED;
				return text(untrusted(run.origin, body, RESULT_LIMIT));
			},
		}),
		appTool({
			name: "browser_find",
			modes: ["browser"],
			risk: "none",
			description: "Find elements that match a description and return their snapshot refs.",
			parameters: obj({
				session_id: sessionId,
				query: str({
					minLength: 1,
					maxLength: 200,
					description: 'Element description, e.g. "the cookie consent accept button".',
				}),
			}),
			async execute(args, api) {
				const owned = await sessionFor(deps, api, args.session_id);
				if ("error" in owned) return owned.error;
				const run = await runScript(deps, owned, "snapshot", {}, SNAPSHOT_TIMEOUT_SECONDS);
				if (run.kind !== "ok") return runFailure(run);
				const page = pageSnapshot(run);
				if (page === undefined) return UNEXPECTED;
				const found = findInSnapshot(page.snapshot, args.query);
				if (found.length === 0)
					return text("No element matches the query. Call browser_snapshot to see the whole page.");
				return text(
					untrusted(
						run.origin,
						`title: ${page.title}\nurl: ${run.url ?? ""}\n\n${found.join("\n")}`,
						RESULT_LIMIT,
					),
				);
			},
		}),
		appTool({
			name: "browser_wait_for",
			modes: ["browser"],
			risk: "none",
			description:
				"Wait for page text, element, URL, title, value, or state evidence without delivering input.",
			parameters: obj({
				session_id: sessionId,
				expect: EXPECTATION,
				timeout_ms: opt(
					int({
						minimum: 1,
						maximum: 30_000,
						description: "Polling timeout in milliseconds (default 2000).",
					}),
				),
				poll_ms: opt(
					int({
						minimum: 10,
						maximum: 1_000,
						description: "Polling interval in milliseconds (default 250).",
					}),
				),
			}),
			async execute(args, api) {
				const owned = await sessionFor(deps, api, args.session_id);
				if ("error" in owned) return owned.error;
				const problem = leavesOf(args.expect)
					.map(leafProblem)
					.find((found) => found !== undefined);
				if (problem !== undefined) return text(problem, true);
				const timeoutMs = args.timeout_ms ?? 2_000;
				const run = await runScript(
					deps,
					owned,
					"wait",
					{ expect: args.expect, timeoutMs, pollMs: args.poll_ms ?? 250 },
					Math.ceil(timeoutMs / 1000) + 10,
				);
				if (run.kind !== "ok") return runFailure(run);
				const status = stringField(run.value, "status");
				const elapsed = typeof run.value.elapsedMs === "number" ? run.value.elapsedMs : timeoutMs;
				if (status === "stale_ref") return text(staleRef(), true);
				if (status !== "matched" && status !== "timed_out") return UNEXPECTED;
				const page = untrusted(
					run.origin,
					`title: ${stringField(run.value, "title") ?? ""}\nurl: ${run.url ?? ""}`,
				);
				return text(
					status === "matched"
						? `browser_wait_for: matched after ${elapsed} ms\n${page}`
						: `browser_wait_for: timed_out after ${elapsed} ms. The condition did not hold.\n${page}`,
				);
			},
		}),
		appTool({
			name: "browser_act",
			modes: ["browser"],
			risk: "audit",
			description:
				"Run 1 to 8 short dependent browser actions against current refs, within 8 seconds. The result says whether the steps were dispatched, names any boundary (navigation, dialog, new tab, stale ref, failure), then returns the successor state. Use current refs from browser_snapshot or browser_find; snapshot again after navigation, a stale ref, or an unavailable successor.",
			parameters: obj({
				session_id: sessionId,
				steps: arr(ACT_STEP, { minItems: 1, maxItems: 8 }),
				successor: opt(
					obj({
						filter: opt(FILTER),
						depth: opt(int({ minimum: 1, maximum: 50 })),
					}),
				),
			}),
			async execute(args, api) {
				const owned = await sessionFor(deps, api, args.session_id);
				if ("error" in owned) return owned.error;
				const badRef = args.steps.find((step) => "ref" in step && !REF_PATTERN.test(step.ref));
				if (badRef !== undefined && "ref" in badRef)
					return text(`browser_act: not_dispatched\n${staleRef(badRef.ref)}`, true);
				const run = await runScript(
					deps,
					owned,
					"act",
					{ steps: args.steps, budgetMs: ACT_BUDGET_MS },
					ACT_TIMEOUT_SECONDS,
				);
				if (run.kind === "kernel")
					return text(
						`browser_act: uncertain\n${failureMessage(run.failure)} Call browser_snapshot before acting again.`,
						true,
					);
				if (run.kind === "failed")
					return text(
						`browser_act: uncertain\nThe script failed, so some steps may have run. Call browser_snapshot before acting again.\n${untrusted("browser", run.error, RESULT_LIMIT)}`,
						true,
					);
				return actReport(run, args.steps.length, {
					filter: args.successor?.filter ?? "interactive",
					depth: args.successor?.depth,
				});
			},
		}),
		appTool({
			name: "computer_action",
			modes: ["browser"],
			risk: "audit",
			description:
				"Last resort after playwright_execute and the ref tools: run 1 to 20 mouse, keyboard, clipboard and screenshot actions in order on one browser. Coordinates are pixels in the latest screenshot. Keep each sleep at or below 2000 ms. Put a screenshot last when you need to see the result; the last screenshot is attached as an image.",
			parameters: obj({
				session_id: sessionId,
				actions: arr(COMPUTER_ACTION, { minItems: 1, maxItems: 20 }),
			}),
			async execute(args, api) {
				const owned = await sessionFor(deps, api, args.session_id);
				if ("error" in owned) return owned.error;
				const id = owned.session.id;
				const total = args.actions.length;
				const notes: string[] = [];
				const pending: ComputerAction[] = [];
				let done = 0;
				let image: Screenshot | undefined;
				const stop = async (failure: KernelFailure) => {
					if (failure.error === "not_found") await closeSession(deps.db, id, deps.now());
					return text(
						[`Ran ${done} of ${total} computer actions.`, failureMessage(failure), ...notes].join("\n"),
						true,
					);
				};
				const flush = async () => {
					if (pending.length === 0) return undefined;
					const actions = pending.splice(0);
					const ran = await deps.browsers.computer(id, actions);
					if (!ran.ok) return ran;
					done += actions.length;
					return undefined;
				};
				for (const [index, action] of args.actions.entries()) {
					const queued = batchAction(action);
					if (queued !== undefined) {
						pending.push(queued);
						continue;
					}
					const flushed = await flush();
					if (flushed !== undefined) return stop(flushed);
					const label = `action ${index + 1} ${action.type}`;
					switch (action.type) {
						case "write_clipboard": {
							const written = await deps.browsers.writeClipboard(id, action.text);
							if (!written.ok) return stop(written);
							break;
						}
						case "read_clipboard": {
							const read = await deps.browsers.readClipboard(id);
							if (!read.ok) return stop(read);
							notes.push(`${label}:\n${untrusted("clipboard", read.value)}`);
							break;
						}
						case "get_mouse_position": {
							const position = await deps.browsers.mousePosition(id);
							if (!position.ok) return stop(position);
							notes.push(`${label}: x ${position.value.x}, y ${position.value.y}`);
							break;
						}
						case "screenshot": {
							const shot = await captureScreenshot(deps, id, action.region);
							if (!shot.ok) return stop(shot);
							image = shot.value;
							notes.push(`${label}: taken`);
							break;
						}
						default:
							break;
					}
					done += 1;
				}
				const flushed = await flush();
				if (flushed !== undefined) return stop(flushed);
				const summary = [`Ran ${total} computer action${total === 1 ? "" : "s"}.`, ...notes];
				if (image !== undefined) summary.push("The last screenshot is attached.");
				return {
					output: [
						{ type: "text", text: summary.join("\n") },
						...(image === undefined
							? []
							: [{ type: "image" as const, data: image.data, mimeType: image.mimeType }]),
					],
				};
			},
		}),
	];
}

export function browserWorkerTools(deps: BrowserDeps) {
	return [
		appTool({
			name: "manage_browsers",
			modes: ["browser"],
			risk: "audit",
			executionMode: "sequential",
			description:
				'Manage browsers on the owner\'s persistent profile. Create read-only browsers by default. Immediately before a login, create one with save_changes: true, then delete it after sign-in so the profile saves. Only one writer may exist. "list" and "get" inspect this task\'s browsers.',
			parameters: obj({
				action: oneOf(["create", "update", "list", "get", "delete"]),
				save_changes: opt(bool()),
				session_id: opt(str()),
				start_url: opt(str({ maxLength: 2000 })),
				timeout_seconds: opt(int({ minimum: TIMEOUT_FLOOR_SECONDS, maximum: 259_200 })),
				viewport_width: opt(int({ minimum: 1 })),
				viewport_height: opt(int({ minimum: 1 })),
			}),
			async execute(args, api) {
				const task = await workerTask(deps, api);
				if (task === undefined) return text(NOT_A_WORKER, true);
				const viewport =
					args.viewport_width !== undefined && args.viewport_height !== undefined
						? { width: args.viewport_width, height: args.viewport_height }
						: undefined;
				if ((args.viewport_width === undefined) !== (args.viewport_height === undefined))
					return text("Give viewport_width and viewport_height together.", true);
				switch (args.action) {
					case "create": {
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
						const { sessionId } = created.value;
						if (!(await recordSession(deps.db, { id: sessionId, taskId: task.id, writer }, deps.now()))) {
							await deps.browsers.delete(sessionId);
							return text(
								"Another browser started saving login state first. Only one writer may exist.",
								true,
							);
						}
						await addDomain(deps.db, task.id, args.start_url);
						return text(
							`Created ${writer ? "a writable" : "a read-only"} browser with session_id "${sessionId}".\n${nextActions(sessionId)}`,
						);
					}
					case "list": {
						const sessions = await openSessions(deps.db, task.id);
						if (sessions.length === 0) return text("This task has no open browsers.");
						return text(
							sessions
								.map((session) => `${session.id} ${session.writer ? "writable" : "read-only"}`)
								.join("\n"),
						);
					}
					case "get":
					case "update": {
						const owned = await sessionFor(deps, api, args.session_id);
						if ("error" in owned) return owned.error;
						const found =
							args.action === "update" && viewport !== undefined
								? await deps.browsers.resize(owned.session.id, viewport)
								: await deps.browsers.get(owned.session.id);
						if (!found.ok) {
							if (found.error === "not_found") await closeSession(deps.db, owned.session.id, deps.now());
							return kernelFailure(found);
						}
						if (found.value.deleted) await closeSession(deps.db, owned.session.id, deps.now());
						return text(
							`Browser "${owned.session.id}" is ${found.value.deleted ? "deleted" : "active"} and ${owned.session.writer ? "writable" : "read-only"}.`,
						);
					}
					case "delete": {
						const owned = await sessionFor(deps, api, args.session_id);
						if ("error" in owned) return owned.error;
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
		}),
		appTool({
			name: "playwright_execute",
			modes: ["browser"],
			risk: "audit",
			description:
				"Run a Playwright script in a browser. The code is the body of an async function with page, context and browser in scope; return a compact JSON value. One bounded script per page state: inspect, act, verify, return.",
			parameters: obj({
				session_id: str(),
				code: str({ minLength: 1, maxLength: 20_000 }),
				timeout_sec: opt(int({ minimum: 1, maximum: 20, description: "Default 20." })),
			}),
			async execute(args, api) {
				const owned = await sessionFor(deps, api, args.session_id);
				if ("error" in owned) return owned.error;
				if (await vaultFilled(deps, owned.session.id)) return text(FILLED_SESSION, true);
				const executed = await deps.browsers.execute(
					owned.session.id,
					wrapped(args.code),
					args.timeout_sec ?? 20,
				);
				if (!executed.ok) {
					if (executed.error === "not_found") await closeSession(deps.db, owned.session.id, deps.now());
					return kernelFailure(executed);
				}
				const output = scriptOutput(executed.value);
				await addDomain(deps.db, owned.task.id, output.url);
				const body = untrusted(origin(output.url), output.text, RESULT_LIMIT);
				return output.failed ? text(`The script failed.\n${body}`, true) : text(body);
			},
		}),
		...refTools(deps),
		vaultTool(deps),
		imageTool(deps),
		appTool({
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
		}),
		appTool({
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
				const task = await workerTask(deps, api);
				if (task === undefined) return text(NOT_A_WORKER, true);
				const known = new Set(
					(await deps.db.all<{ id: string }>("SELECT id FROM browser_images WHERE task_id = ?", task.id)).map(
						(row) => row.id,
					),
				);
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
		}),
	];
}
