import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolExecutionApi, ToolExecutionResult } from "@earendil-works/pi-durable";
import {
	arr,
	bool,
	compile,
	int,
	lit,
	nullable,
	obj,
	oneOf,
	opt,
	str,
	union,
	type Validator,
} from "@earendil-works/pi-schema";
import type { KernelResult, Region, Screenshot } from "../../../integrations/kernel";
import { type AgentDeps, text, untrusted } from "../../tool-kit";
import { type BrowserSession, closeSession, ownedSession } from "./sessions";
import { addDomain, type BrowserTask, taskForConversation } from "./tasks";

export type BrowserDeps = Pick<AgentDeps, "db" | "now" | "browsers" | "browserProfile" | "vault" | "files">;

export type Owned = { task: BrowserTask; session: BrowserSession };

export type KernelFailure = KernelResult<unknown> & { ok: false };

export const RESULT_LIMIT = 12_000;

export const sessionId = str({ minLength: 1, description: "A session_id from manage_browsers." });

export const refProperty = (description = 'Element reference from browser_snapshot, e.g. "e12".') =>
	str({ minLength: 1, maxLength: 40, description });

const KERNEL_FAILURE = {
	not_found: "Kernel has no such browser. Create a new one.",
	conflict: "Kernel refused the request because of a conflict.",
	rate_limited: "Kernel is rate limiting requests. Wait a moment and try again.",
	failed: "The Kernel request failed",
} as const;

export const failureMessage = (result: KernelFailure) =>
	result.error === "failed" ? `${KERNEL_FAILURE.failed}: ${result.detail}.` : KERNEL_FAILURE[result.error];

export const kernelFailure = (result: KernelFailure) => text(failureMessage(result), true);

export async function closedIfGone(deps: BrowserDeps, id: string, failure: KernelFailure) {
	if (failure.error === "not_found") await closeSession(deps.db, id, deps.now());
	return failure;
}

export const notAWorker = () => text("Only the browser worker can use this tool.", true);

export async function ownedBy(deps: BrowserDeps, task: BrowserTask, id: string) {
	const session = await ownedSession(deps.db, task.id, id);
	if (session === undefined)
		return {
			error: text("Browser session not found. Use a session_id that manage_browsers created.", true),
		} as const;
	return { task, session } as const;
}

export async function sessionFor(deps: BrowserDeps, api: ToolExecutionApi, id: string) {
	const task = await taskForConversation(deps.db, api.conversationId);
	if (task === undefined) return { error: notAWorker() } as const;
	return ownedBy(deps, task, id);
}

export const origin = (url: string | undefined) =>
	url !== undefined && URL.canParse(url) ? new URL(url).origin : "browser";

export const staleRef = (ref?: string) =>
	`${ref === undefined ? "A ref" : `Ref ${ref}`} is stale or unknown. Call browser_snapshot again and use a ref from the new snapshot.`;

export const refProblem = (ref: string | undefined) =>
	ref !== undefined && !REF_PATTERN.test(ref) ? staleRef(ref) : undefined;

const PAGE = obj({ title: str(), snapshot: str() });

const SCRIPT_RESULTS = {
	snapshot: compile(PAGE),
	act: compile(
		obj({
			outcome: oneOf(["done", "stale", "failed"]),
			error: nullable(str()),
			successor: union([PAGE, obj({ error: str() })]),
		}),
	),
	probe: compile(
		union([
			obj({ status: lit("no_focus") }),
			obj({
				status: oneOf(["ok", "no_fields"]),
				origin: str(),
				frame: obj({ index: int(), url: str() }),
				roles: arr(str()),
			}),
		]),
	),
	fill: compile(obj({ filledClaims: arr(str()), success: bool(), reason: opt(oneOf(["origin", "frame"])) })),
	image: compile(
		union([
			obj({ found: lit(false) }),
			obj({ found: lit(true), image: lit(false) }),
			obj({ found: lit(true), status: int(), mediaType: str(), data: str() }),
		]),
	),
};

type Scripts = typeof SCRIPT_RESULTS;

type Scripted = keyof Scripts;

export type ScriptValue<N extends Scripted> = Scripts[N] extends Validator<infer T> ? T : never;

const VALIDATORS: { [N in Scripted]: Validator<ScriptValue<N>> } = SCRIPT_RESULTS;

export type ScriptRun<T> =
	| { kind: "kernel"; failure: KernelFailure }
	| { kind: "failed"; error: string }
	| { kind: "unexpected" }
	| { kind: "ok"; url: string | undefined; origin: string; value: T };

export async function runScript<N extends Scripted>(
	deps: BrowserDeps,
	owned: Owned,
	name: N,
	input: JsonValue,
	timeoutSeconds: number,
): Promise<ScriptRun<ScriptValue<N>>> {
	const executed = await deps.browsers.script(owned.session.id, name, input, timeoutSeconds);
	if (!executed.ok) return { kind: "kernel", failure: await closedIfGone(deps, owned.session.id, executed) };
	if (!executed.value.success) return { kind: "failed", error: executed.value.error };
	const { url, value } = executed.value;
	await addDomain(deps.db, owned.task.id, url);
	if (!VALIDATORS[name].check(value)) return { kind: "unexpected" };
	return { kind: "ok", url, origin: origin(url), value };
}

export const UNEXPECTED = text("Kernel returned an unexpected result. Call browser_snapshot again.", true);

export function runFailure(run: Exclude<ScriptRun<unknown>, { kind: "ok" }>): ToolExecutionResult {
	switch (run.kind) {
		case "kernel":
			return kernelFailure(run.failure);
		case "failed":
			return text(`The script failed.\n${untrusted("browser", run.error, RESULT_LIMIT)}`, true);
		case "unexpected":
			return UNEXPECTED;
	}
}

const MASK_TIMEOUT_SECONDS = 10;

export async function captureScreenshot(
	deps: BrowserDeps,
	id: string,
	region: Region | undefined,
): Promise<KernelResult<Screenshot>> {
	const added = await deps.browsers.script(id, "maskAdd", {}, MASK_TIMEOUT_SECONDS);
	if (!added.ok) return added;
	if (!added.value.success) return { ok: false, error: "failed", detail: "the screenshot mask failed" };
	try {
		return await deps.browsers.screenshot(id, region);
	} finally {
		await deps.browsers.script(id, "maskRemove", {}, MASK_TIMEOUT_SECONDS);
	}
}

const REF_PATTERN = /^(?:f\d+)?e\d+$/;

const INTERACTIVE_ROLES = new Set([
	"alert",
	"alertdialog",
	"button",
	"checkbox",
	"combobox",
	"dialog",
	"heading",
	"link",
	"listbox",
	"menuitem",
	"menuitemcheckbox",
	"menuitemradio",
	"option",
	"radio",
	"searchbox",
	"slider",
	"spinbutton",
	"switch",
	"tab",
	"textbox",
	"treeitem",
]);

const indent = (line: string) => line.length - line.trimStart().length;
const role = (line: string) => /^\s*- ([a-z]+)/.exec(line)?.[1];
const structure = (line: string) => line.replace(/"(?:[^"\\]|\\.)*"/g, "").split(": ", 1)[0] ?? "";
const hasRef = (line: string) => /\[ref=(?:f\d+)?e\d+\]/.test(structure(line));

export function limitDepth(snapshot: string, depth: number): string {
	const lines = snapshot.split("\n").filter((line) => line.trim() !== "");
	let base = Number.POSITIVE_INFINITY;
	for (const line of lines) base = Math.min(base, indent(line));
	return lines.filter((line) => (indent(line) - base) / 2 < depth).join("\n");
}

export function interactive(snapshot: string): string {
	return snapshot
		.split("\n")
		.filter((line) => hasRef(line) && INTERACTIVE_ROLES.has(role(line) ?? ""))
		.map((line) => line.trim())
		.join("\n");
}
