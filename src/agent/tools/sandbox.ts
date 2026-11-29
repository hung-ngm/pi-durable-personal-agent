import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import type { ExecInput, ExecResult } from "../../sandbox/user-sandbox";
import type { AgentDeps } from "../harness";
import { closeSessions, recordSession } from "../sandbox/sessions";
import { logTiming } from "../tool-timing";
import { appTool } from "./manifest";
import { text } from "./result";
import { untrusted } from "./untrusted";

const DEFAULT_SECONDS = 60;
const OUTPUT_LIMIT = 12_100;

type Answer<T> = { ok: true; value: T } | { ok: false; error: string };

async function answer<T>(tool: string, call: Promise<T>): Promise<Answer<T>> {
	try {
		return { ok: true, value: await call };
	} catch (error) {
		const message = (error instanceof Error ? error.message : String(error)).slice(0, 300);
		logTiming({ event: "sandbox_error", tool, error: message });
		return { ok: false, error: message };
	}
}

function exitLine(result: ExecResult, input: ExecInput): string {
	if (input.background && result.exitCode === 0)
		return "Running in the background with no time limit. Its pid and the log file with its output follow.";
	const why =
		result.exitCode === 124
			? ` The command hit its ${input.timeoutSeconds} s time limit.`
			: result.exitCode === 137
				? " The command was killed, usually because it ignored its time limit."
				: "";
	const cut = result.cutBytes > 0 ? ` ${result.cutBytes} bytes were cut from the middle of the output.` : "";
	return `Exit code ${result.exitCode}.${why}${cut}`;
}

export function sandboxTools(deps: Pick<AgentDeps, "sandbox" | "db" | "now">) {
	return [
		appTool({
			name: "sandbox_exec",
			modes: ["chat", "routine"],
			risk: "audit",
			description:
				"Run a bash command in the owner's Linux sandbox, a Debian container where you are root, with curl, git, python3 and node. It runs in /workspace. Returns the exit code, then stdout and stderr together, cut to the first 3,000 and the last 9,000 characters. The time limit is 60 s unless you set timeoutSeconds, at most 600 s. With background true the command keeps running with no time limit and its output goes to a log file. The network is blocked. Each sandbox_exec is recorded in the audit log.",
			parameters: obj({
				command: str({ minLength: 1, maxLength: 20_000 }),
				timeoutSeconds: opt(int({ minimum: 1, maximum: 600, description: "Default 60." })),
				background: opt(
					bool({
						description:
							"Keep the command running after this call returns, with no time limit and its output in a log file. Default false.",
					}),
				),
			}),
			async execute({ command, timeoutSeconds, background }) {
				const input = {
					command,
					timeoutSeconds: timeoutSeconds ?? DEFAULT_SECONDS,
					background: background ?? false,
				};
				const answered = await answer("sandbox_exec", deps.sandbox.exec(input));
				if (!answered.ok)
					return text(
						`The sandbox call failed (${answered.error}), so the command may still have run. Check for its effects before you run it again.`,
						true,
					);
				const result = answered.value;
				await recordSession(deps.db, result.session, deps.now());
				return text(`${exitLine(result, input)}\n${untrusted("sandbox", result.output, OUTPUT_LIMIT)}`);
			},
		}),
		appTool({
			name: "sandbox_read",
			modes: ["chat", "routine"],
			risk: "none",
			description:
				"Read a text file in the owner's sandbox. A relative path is under /workspace. Returns the first 12,000 characters.",
			parameters: obj({ path: str({ minLength: 1, maxLength: 4096 }) }),
			replay: "safe",
			async execute({ path }) {
				const answered = await answer("sandbox_read", deps.sandbox.read(path));
				if (!answered.ok)
					return text(`The sandbox call failed (${answered.error}), so the file was not read.`, true);
				const result = answered.value;
				if (!result.ok) return text(result.error, true);
				await recordSession(deps.db, result.session, deps.now());
				const cut =
					result.cutBytes > 0
						? `The first 12,000 characters follow. The other ${result.cutBytes} bytes were cut.\n`
						: "";
				return text(`${cut}${untrusted("sandbox", result.text, OUTPUT_LIMIT)}`);
			},
		}),
		appTool({
			name: "sandbox_write",
			modes: ["chat", "routine"],
			risk: "none",
			description:
				"Write a text file in the owner's sandbox, replacing any file at that path and creating its folders. A relative path is under /workspace.",
			parameters: obj({
				path: str({ minLength: 1, maxLength: 4096 }),
				content: str({ maxLength: 1_000_000 }),
			}),
			replay: "safe",
			async execute({ path, content }) {
				const answered = await answer("sandbox_write", deps.sandbox.write(path, content));
				if (!answered.ok)
					return text(
						`The sandbox call failed (${answered.error}), so the file may not have been written.`,
						true,
					);
				const result = answered.value;
				if (!result.ok) return text(result.error, true);
				await recordSession(deps.db, result.session, deps.now());
				return text(`Wrote ${path}.`);
			},
		}),
		appTool({
			name: "sandbox_stop",
			modes: ["chat", "routine"],
			risk: "none",
			description:
				"Stop the owner's sandbox, ending every process in it. Nothing in it survives a stop yet. It also stops by itself after 30 idle minutes.",
			parameters: obj({}),
			replay: "safe",
			async execute() {
				const answered = await answer("sandbox_stop", deps.sandbox.stop());
				if (!answered.ok)
					return text(`The sandbox call failed (${answered.error}), so it may still be running.`, true);
				await closeSessions(deps.db, deps.now());
				return text("Stopped the sandbox. The next command starts a fresh one.");
			},
		}),
	];
}
