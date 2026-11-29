import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import {
	arr,
	bool,
	int,
	lit,
	num,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	union,
} from "@earendil-works/pi-schema";
import { findInSnapshot, interactive, limitDepth, subtree } from "../browser/snapshot";
import {
	type BrowserDeps,
	failureMessage,
	knownRef,
	RESULT_LIMIT,
	refProblem,
	refProperty,
	runFailure,
	runScript,
	type ScriptRun,
	type ScriptValue,
	sessionFor,
	sessionId,
	staleRef,
} from "./browser-shared";
import { appTool } from "./manifest";
import { text } from "./result";
import { untrusted } from "./untrusted";

const SNAPSHOT_DEPTH = 15;
const SNAPSHOT_TIMEOUT_SECONDS = 15;
const ACT_BUDGET_MS = 4_500;
const ACT_TIMEOUT_SECONDS = 8;
const ACT_STATE_LIMIT = 4_000;

const cut = (value: string, limit: number) =>
	value.length > limit ? `${value.slice(0, limit)}\n[cut at ${limit} characters]` : value;

function present(snapshot: string, filter: "all" | "interactive", depth: number | undefined): string {
	if (filter === "interactive")
		return interactive(depth === undefined ? snapshot : limitDepth(snapshot, depth));
	return limitDepth(snapshot, depth ?? SNAPSHOT_DEPTH);
}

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
			return (
				refProblem(leaf.ref) ??
				([leaf.value, leaf.checked, leaf.selected, leaf.expanded].every((state) => state === undefined)
					? "A ref condition needs value, checked, selected or expanded."
					: undefined)
			);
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

function actReport(
	run: Extract<ScriptRun<ScriptValue<"act">>, { kind: "ok" }>,
	total: number,
	successor: { filter: "all" | "interactive"; depth: number | undefined },
): ToolExecutionResult {
	const { steps, boundary, detail, successor: next } = run.value;
	const dispatched = steps.filter((step) => step.outcome === "dispatched").length;
	const status =
		dispatched === 0
			? "not_dispatched"
			: boundary === "action_failed" || boundary === "timeout"
				? "uncertain"
				: "dispatched";
	const lines = [`browser_act: ${status}`, `dispatched_steps: ${dispatched} of ${total}`];
	if (boundary !== null) lines.push(`boundary: ${boundary}`);
	if (boundary === "stale_ref") lines.push(staleRef(knownRef(detail ?? undefined)));
	const page: string[] = [];
	for (const step of steps)
		if (step.outcome === "failed")
			page.push(`step ${step.index + 1} ${step.type} failed: ${step.error ?? "unknown error"}`);
	if (boundary === "dialog" && detail !== null) page.push(`dialog, dismissed: ${detail}`);
	if ("error" in next) page.push(`successor unavailable: ${next.error}. Call browser_snapshot.`);
	else
		page.push(
			`successor: ${next.title} (${run.url ?? "unknown URL"})`,
			"current state:",
			cut(present(next.snapshot, successor.filter, successor.depth), ACT_STATE_LIMIT),
		);
	return text(
		[...lines, untrusted(run.origin, page.join("\n"), RESULT_LIMIT)].join("\n"),
		status === "not_dispatched",
	);
}

export function refTools(deps: BrowserDeps) {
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
				const bad = refProblem(args.ref);
				if (bad !== undefined) return text(bad, true);
				const run = await runScript(deps, owned, "snapshot", {}, SNAPSHOT_TIMEOUT_SECONDS);
				if (run.kind !== "ok") return runFailure(run);
				const { title, snapshot } = run.value;
				const scoped = args.ref === undefined ? snapshot : subtree(snapshot, args.ref);
				if (scoped === undefined) return text(staleRef(args.ref), true);
				const shown = present(scoped, args.filter ?? "all", args.depth);
				return text(
					untrusted(run.origin, `title: ${title}\nurl: ${run.url ?? ""}\n\n${shown}`, RESULT_LIMIT),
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
				const bad = refProblem(args.ref);
				if (bad !== undefined) return text(bad, true);
				const run = await runScript(deps, owned, "text", { ref: args.ref ?? null }, SNAPSHOT_TIMEOUT_SECONDS);
				if (run.kind !== "ok") return runFailure(run);
				if (!run.value.found) return text(staleRef(args.ref), true);
				return text(untrusted(run.origin, run.value.text, RESULT_LIMIT));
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
				const found = findInSnapshot(run.value.snapshot, args.query);
				if (found.length === 0)
					return text("No element matches the query. Call browser_snapshot to see the whole page.");
				return text(
					untrusted(
						run.origin,
						`title: ${run.value.title}\nurl: ${run.url ?? ""}\n\n${found.join("\n")}`,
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
				const { status, elapsedMs, title } = run.value;
				if (status === "stale_ref") return text(staleRef(), true);
				const page = untrusted(run.origin, `title: ${title}\nurl: ${run.url ?? ""}`);
				return text(
					status === "matched"
						? `browser_wait_for: matched after ${elapsedMs} ms\n${page}`
						: `browser_wait_for: timed_out after ${elapsedMs} ms. The condition did not hold.\n${page}`,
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
				const bad = args.steps
					.map((step) => ("ref" in step ? refProblem(step.ref) : undefined))
					.find((problem) => problem !== undefined);
				if (bad !== undefined) return text(`browser_act: not_dispatched\n${bad}`, true);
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
				if (run.kind !== "ok")
					return text(
						`browser_act: uncertain\nThe script failed, so some steps may have run. Call browser_snapshot before acting again.${run.kind === "failed" ? `\n${untrusted("browser", run.error, RESULT_LIMIT)}` : ""}`,
						true,
					);
				return actReport(run, args.steps.length, {
					filter: args.successor?.filter ?? "interactive",
					depth: args.successor?.depth,
				});
			},
		}),
	];
}
