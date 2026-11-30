import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolExecutionApi, ToolExecutionResult } from "@earendil-works/pi-durable";
import { str } from "@earendil-works/pi-schema";
import type {
	Browsers,
	KernelResult,
	Region,
	Screenshot,
	ScriptName,
	ScriptValue,
} from "../../../../integrations/kernel";
import type { Db } from "../../../core/db";
import { text } from "../../../core/tools";
import { untrusted } from "../../../core/untrusted";
import type { Vault } from "../../vault";
import { type BrowserSession, closeSession, ownedSession } from "../sessions";
import { addDomain, type BrowserTask, taskForConversation } from "../tasks";

export type OperatorDeps = {
	db: Db;
	now(): number;
	browsers: Browsers;
	browserProfile: string;
	vault: Vault;
	files: R2Bucket;
};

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

export async function closedIfGone(deps: OperatorDeps, id: string, failure: KernelFailure) {
	if (failure.error === "not_found") await closeSession(deps.db, id, deps.now());
	return failure;
}

export const notTheOperator = () => text("Only the browser worker can use this tool.", true);

export async function ownedBy(deps: OperatorDeps, task: BrowserTask, id: string) {
	const session = await ownedSession(deps.db, task.id, id);
	if (session === undefined)
		return {
			error: text("Browser session not found. Use a session_id that manage_browsers created.", true),
		} as const;
	return { task, session } as const;
}

export async function sessionFor(deps: OperatorDeps, api: ToolExecutionApi, id: string) {
	const task = await taskForConversation(deps.db, api.conversationId);
	if (task === undefined) return { error: notTheOperator() } as const;
	return ownedBy(deps, task, id);
}

export const origin = (url: string | undefined) =>
	url !== undefined && URL.canParse(url) ? new URL(url).origin : "browser";

export const staleRef = (ref?: string) =>
	`${ref === undefined ? "A ref" : `Ref ${ref}`} is stale or unknown. Call browser_snapshot again and use a ref from the new snapshot.`;

export const refProblem = (ref: string | undefined) =>
	ref !== undefined && !REF_PATTERN.test(ref) ? staleRef(ref) : undefined;

export type ScriptRun<T> =
	| { kind: "kernel"; failure: KernelFailure }
	| { kind: "failed"; error: string }
	| { kind: "unexpected" }
	| { kind: "ok"; url: string | undefined; origin: string; value: T };

export async function runScript<N extends ScriptName>(
	deps: OperatorDeps,
	owned: Owned,
	name: N,
	input: JsonValue,
	timeoutSeconds: number,
): Promise<ScriptRun<ScriptValue<N>>> {
	const executed = await deps.browsers.script(owned.session.id, name, input, timeoutSeconds);
	if (!executed.ok) return { kind: "kernel", failure: await closedIfGone(deps, owned.session.id, executed) };
	const ran = executed.value;
	if (ran.success === false) return { kind: "failed", error: ran.error };
	await addDomain(deps.db, owned.task.id, ran.url);
	if (ran.success === "unexpected") return { kind: "unexpected" };
	return { kind: "ok", url: ran.url, origin: origin(ran.url), value: ran.value };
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
	deps: OperatorDeps,
	id: string,
	region: Region | undefined,
): Promise<KernelResult<Screenshot>> {
	const added = await deps.browsers.script(id, "maskAdd", {}, MASK_TIMEOUT_SECONDS);
	if (!added.ok) return added;
	if (added.value.success !== true)
		return { ok: false, error: "failed", detail: "the screenshot mask failed" };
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
