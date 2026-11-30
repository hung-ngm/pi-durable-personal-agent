import { arr, bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { previewLink, previewRequest } from "../../../container/preview";
import {
	type ExecInput,
	type ExecResult,
	PREVIEW_PROBLEM,
	type Sandbox,
	type Session,
} from "../../../container/protocol";
import type { SaveProblem } from "../../../container/workspace";
import { log } from "../../../lib/log";
import { errorText } from "../../../lib/parse";
import type { Db } from "../../core/db";
import { appTool, text } from "../../core/tools";
import { untrusted } from "../../core/untrusted";
import type { DeniedHosts } from "./egress";
import { allowHosts, type Host, MAX_HOSTS, parseHost } from "./hosts";
import { exposePort } from "./ports";
import { closeSessions, recordSession } from "./sessions";

export type SandboxDeps = {
	sandbox: Sandbox;
	sandboxDenied: DeniedHosts;
	db: Db;
	now(): number;
	previewDomain: string | null;
	appUrl: string;
};

const DEFAULT_SECONDS = 60;
const PROBE_MS = 5_000;
const OUTPUT_LIMIT = 12_100;

type Answer<T> = { ok: true; value: T } | { ok: false; error: string };

async function answer<T>(tool: string, call: Promise<T>): Promise<Answer<T>> {
	try {
		return { ok: true, value: await call };
	} catch (error) {
		const message = errorText(error);
		log({ event: "sandbox_error", tool, error: message });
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
				: result.exitCode === 143
					? " The command was ended by sandbox_stop."
					: "";
	const cut = result.cutBytes > 0 ? ` ${result.cutBytes} bytes were cut from the middle of the output.` : "";
	return `Exit code ${result.exitCode}.${why}${cut}`;
}

const saveLine = (problem: SaveProblem | null) =>
	problem === null
		? ""
		: problem.kind === "failing"
			? `\nThe last save of /workspace failed (${problem.error}), so the work since the last good save is not kept yet.`
			: `\nThe sandbox stopped while its saves were failing (${problem.error}), so the work in /workspace since the last good save is lost.`;

const deniedLine = (hosts: string[]) =>
	hosts.length === 0
		? ""
		: `\nThe sandbox refused requests to ${hosts.join(", ")} while this command ran. If the task needs a host, ask the owner with sandbox_allow_host, then run the command again.`;

function hostList(args: unknown): { hosts: Host[]; reason: string } {
	if (typeof args !== "object" || args === null || !("hosts" in args) || !Array.isArray(args.hosts))
		throw new Error(`hosts must be a list of one to ${MAX_HOSTS} host names.`);
	const hosts = args.hosts.map((name: unknown) => {
		if (typeof name !== "string") throw new Error("Each host must be a string.");
		const parsed = parseHost(name);
		if (!parsed.ok) throw new Error(parsed.error);
		return parsed.host;
	});
	const reason = "reason" in args && typeof args.reason === "string" ? args.reason : "";
	return { hosts: [...new Set(hosts)], reason };
}

const afterProbeLimit = () =>
	new Promise<null>((resolve) =>
		AbortSignal.timeout(PROBE_MS).addEventListener("abort", () => resolve(null)),
	);

async function probe(sandbox: Sandbox, link: string, port: number, session: Session): Promise<string> {
	const request = previewRequest(new Request(link), port, session.id);
	let response: Response | null;
	try {
		response = await Promise.race([sandbox.fetch(request), afterProbeLimit()]);
	} catch (error) {
		log({ event: "sandbox_error", tool: "sandbox_expose_port", error: "probe failed" });
		return `The check of GET / failed (${error instanceof Error ? error.name : "unknown error"}).`;
	}
	if (response === null) return `Nothing answered GET / on port ${port} within 5 s.`;
	await response.body?.cancel();
	const problem = response.headers.get(PREVIEW_PROBLEM);
	if (problem === "unreachable")
		return `Nothing listens on port ${port} where the link can reach it. Start the server with background true, listening on 0.0.0.0 and not 127.0.0.1, then share the port again to check.`;
	if (problem === "stopped") return "The sandbox stopped before the check, so the link shows an error page.";
	return `GET / on the link answered ${response.status}.`;
}

function exposeTool(deps: Pick<SandboxDeps, "sandbox" | "db" | "now" | "appUrl">, domain: string) {
	return appTool({
		name: "sandbox_expose_port",
		modes: ["chat", "routine"],
		risk: "audit",
		description:
			"Share a web server that runs in the owner's sandbox, and get a link that opens it in a browser. Start the server first with sandbox_exec and background true, listening on 0.0.0.0. Returns the link and what GET / answered. Anyone with the link can open it without signing in. It works until the sandbox stops, which is 10 minutes after the last command or page request, and for 24 hours at most. Sharing the same port again in the same session returns the same link. Recorded in the audit log.",
		parameters: obj({ port: int({ minimum: 1, maximum: 65_535 }) }),
		replay: "safe",
		async execute({ port }) {
			const answered = await answer("sandbox_expose_port", deps.sandbox.status());
			if (!answered.ok)
				return text(`The sandbox call failed (${answered.error}), so no link was made.`, true);
			const { session } = answered.value;
			if (session === null)
				return text(
					"The sandbox is not running, so there is nothing to share. Start the server with sandbox_exec and background true, then share its port.",
					true,
				);
			await recordSession(deps.db, session, deps.now());
			const link = previewLink(await exposePort(deps.db, session, port, deps.now()), domain, deps.appUrl);
			return text(`Port ${port} is shared at ${link}\n${await probe(deps.sandbox, link, port, session)}`);
		},
	});
}

export function sandboxTools(deps: SandboxDeps) {
	return [
		appTool({
			name: "sandbox_exec",
			modes: ["chat", "routine"],
			risk: "audit",
			description:
				"Run a bash command in the owner's Linux sandbox, a Debian container where you are root, with curl, git, python3 and node. It runs in /workspace. Returns the exit code, then stdout and stderr together, cut to the first 3,000 and the last 9,000 characters. The time limit is 60 s unless you set timeoutSeconds, at most 600 s. With background true the command keeps running with no time limit and its output goes to a log file. A command reaches only the hosts the owner approved with sandbox_allow_host, over HTTP and HTTPS. Any other request fails at once with 403. Each sandbox_exec is recorded in the audit log.",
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
				const mark = deps.sandboxDenied.mark();
				const answered = await answer("sandbox_exec", deps.sandbox.exec(input));
				const denied = deniedLine(deps.sandboxDenied.since(mark));
				if (!answered.ok)
					return text(
						`The sandbox call failed (${answered.error}), so the command may still have run. Check for its effects before you run it again.`,
						true,
					);
				const result = answered.value;
				await recordSession(deps.db, result.session, deps.now());
				return text(
					`${exitLine(result, input)}${saveLine(result.saveError)}${denied}\n${untrusted("sandbox", result.output, OUTPUT_LIMIT)}`,
				);
			},
		}),
		appTool({
			name: "sandbox_allow_host",
			modes: ["chat", "routine"],
			risk: "approve",
			description: `Ask the owner to let the sandbox reach up to ${MAX_HOSTS} exact host names, such as registry.npmjs.org, over HTTP and HTTPS. Use it when a command got a 403 with x-sandbox-denied for a host the task needs, then run the command again. The owner approves first. A name stays approved, and covers that exact name only, not its subdomains. IP addresses, wildcards, ports and names with no dot are refused.`,
			parameters: obj({
				hosts: arr(str({ minLength: 1, maxLength: 253 }), { minItems: 1, maxItems: MAX_HOSTS }),
				reason: str({
					minLength: 1,
					maxLength: 500,
					description: "Why the task needs these hosts. The owner sees it.",
				}),
			}),
			replay: "safe",
			prepareArguments: hostList,
			async execute(args) {
				const { hosts } = hostList(args);
				const added = new Set(await allowHosts(deps.db, hosts, deps.now()));
				const already = hosts.filter((host) => !added.has(host));
				const was =
					already.length === 0
						? ""
						: ` ${already.join(", ")} ${already.length === 1 ? "was" : "were"} already approved.`;
				return text(
					`The owner approved. The sandbox can now reach ${hosts.join(", ")}.${was} Run the command again.`,
				);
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
				"Stop the owner's sandbox, ending every process in it, background commands included. Only /workspace survives: it is saved first and restored on the next start. The sandbox also stops by itself after 10 idle minutes.",
			parameters: obj({}),
			replay: "safe",
			async execute() {
				const answered = await answer("sandbox_stop", deps.sandbox.stop());
				if (!answered.ok)
					return text(`The sandbox call failed (${answered.error}), so it may still be running.`, true);
				const { savedBytes, error } = answered.value;
				if (error !== null)
					return text(
						`The save of /workspace failed (${error}), so the sandbox was not stopped and keeps its files. It tries the save again, and stops anyway after 6 hours of failed saves.`,
						true,
					);
				await closeSessions(deps.db, deps.now());
				return text(
					savedBytes === null
						? "Stopped the sandbox. The next command starts a fresh one with /workspace as it was last saved."
						: `Saved /workspace (${savedBytes} bytes stored) and stopped the sandbox. The next command starts a fresh one with /workspace restored.`,
				);
			},
		}),
		...(deps.previewDomain === null ? [] : [exposeTool(deps, deps.previewDomain)]),
	];
}
