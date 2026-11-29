import { int, lit, obj, oneOf, opt, str, union } from "@earendil-works/pi-schema";
import { interactive, limitDepth } from "../browser/snapshot";
import {
	type BrowserDeps,
	failureMessage,
	RESULT_LIMIT,
	refProblem,
	refProperty,
	runFailure,
	runScript,
	sessionFor,
	sessionId,
	staleRef,
} from "./browser-shared";
import { appTool } from "./manifest";
import { text } from "./result";
import { untrusted } from "./untrusted";

const SNAPSHOT_DEPTH = 15;
const SNAPSHOT_TIMEOUT_SECONDS = 15;
const ACT_TIMEOUT_SECONDS = 8;
const ACT_STATE_LIMIT = 4_000;

const cut = (value: string, limit: number) =>
	value.length > limit ? `${value.slice(0, limit)}\n[cut at ${limit} characters]` : value;

const ACTION = union([
	obj({ type: oneOf(["click", "hover", "scroll"]), ref: refProperty() }),
	obj({ type: lit("fill"), ref: refProperty(), value: str({ maxLength: 4000 }) }),
	obj({ type: lit("select"), ref: refProperty(), value: str({ description: "Option value or label." }) }),
	obj({
		type: lit("press"),
		key: str({
			minLength: 1,
			maxLength: 60,
			description: 'Playwright key at the current focus, e.g. "Enter" or "Control+A".',
		}),
	}),
	obj({ type: lit("wait"), ms: int({ minimum: 0, maximum: 4000 }) }),
]);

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
				filter: opt(oneOf(["all", "interactive"])),
				depth: opt(int({ minimum: 1, maximum: 50, description: "Maximum tree depth (default 15)." })),
			}),
			async execute(args, api) {
				const owned = await sessionFor(deps, api, args.session_id);
				if ("error" in owned) return owned.error;
				const run = await runScript(deps, owned, "snapshot", {}, SNAPSHOT_TIMEOUT_SECONDS);
				if (run.kind !== "ok") return runFailure(run);
				const { title, snapshot } = run.value;
				const shown =
					args.filter === "interactive"
						? interactive(args.depth === undefined ? snapshot : limitDepth(snapshot, args.depth))
						: limitDepth(snapshot, args.depth ?? SNAPSHOT_DEPTH);
				return text(
					untrusted(run.origin, `title: ${title}\nurl: ${run.url ?? ""}\n\n${shown}`, RESULT_LIMIT),
				);
			},
		}),
		appTool({
			name: "browser_act",
			modes: ["browser"],
			risk: "audit",
			description:
				"Run one action on a ref from browser_snapshot, press a key, or wait, then return the page title and its interactive elements. Snapshot again after a stale ref.",
			parameters: obj({ session_id: sessionId, action: ACTION }),
			async execute(args, api) {
				const owned = await sessionFor(deps, api, args.session_id);
				if ("error" in owned) return owned.error;
				const ref = "ref" in args.action ? args.action.ref : undefined;
				const bad = refProblem(ref);
				if (bad !== undefined) return text(`browser_act: not_dispatched\n${bad}`, true);
				const run = await runScript(deps, owned, "act", { action: args.action }, ACT_TIMEOUT_SECONDS);
				if (run.kind === "kernel")
					return text(
						`browser_act: uncertain\n${failureMessage(run.failure)} Call browser_snapshot before acting again.`,
						true,
					);
				if (run.kind !== "ok")
					return text(
						`browser_act: uncertain\nThe script failed, so the action may have run. Call browser_snapshot before acting again.${run.kind === "failed" ? `\n${untrusted("browser", run.error, RESULT_LIMIT)}` : ""}`,
						true,
					);
				const { outcome, error, successor } = run.value;
				if (outcome === "stale") return text(`browser_act: not_dispatched\n${staleRef(ref)}`, true);
				const page = error === null ? [] : [`failed: ${error}`];
				if ("error" in successor) page.push(`page unavailable: ${successor.error}. Call browser_snapshot.`);
				else
					page.push(
						`page: ${successor.title} (${run.url ?? "unknown URL"})`,
						cut(interactive(successor.snapshot), ACT_STATE_LIMIT),
					);
				return text(
					`browser_act: ${outcome === "done" ? "dispatched" : "uncertain"}\n${untrusted(run.origin, page.join("\n"), RESULT_LIMIT)}`,
				);
			},
		}),
	];
}
