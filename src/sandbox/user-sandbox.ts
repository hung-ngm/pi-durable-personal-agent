import { DurableObject } from "cloudflare:workers";
import { DirectoryBackup, type DirectoryBackupRecord, Files, SandboxFileError } from "@cloudflare/sandbox";
import {
	afterFailure,
	afterSave,
	givenUp,
	IDLE_MS,
	NOTHING_SAVED,
	type Saved,
	type SaveProblem,
	saveDue,
} from "./workspace";

export type Session = { id: string; startedAt: number };
export type ExecInput = { command: string; timeoutSeconds: number; background: boolean };
export type ExecResult = {
	session: Session;
	exitCode: number;
	output: string;
	cutBytes: number;
	saveError: SaveProblem | null;
};
export type FileResult<T> = ({ ok: true; session: Session } & T) | { ok: false; error: string };
export type Sandbox = {
	exec(input: ExecInput): Promise<ExecResult>;
	read(path: string): Promise<FileResult<{ text: string; cutBytes: number }>>;
	write(path: string, content: string): Promise<FileResult<object>>;
	stop(): Promise<Stopped>;
	status(): Promise<{ session: Session | null; savedAt: number | null }>;
	fetch(request: Request): Promise<Response>;
};
export type Stopped = { savedBytes: number | null; error: string | null };

type SaveOutcome = { kind: "saved"; bytes: number } | { kind: "skipped" } | { kind: "failed"; error: string };

const INACTIVITY_MS = 30 * 60 * 1000;
const SAVED = "saved";
const WORKSPACE = "/workspace";
const MARKER_DIR = "/run/sandbox";
const MARKER = `${MARKER_DIR}/session`;
const MARKER_LINE = /^(\S+) (\d+)\n?$/;
const MAX_SECONDS = 600;
const HEAD = 3_000;
const TAIL = 9_000;
const READ_LIMIT = 12_000;
const READ_BYTES = READ_LIMIT * 4;
const IN_WORKSPACE = { cwd: WORKSPACE };
const CA = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
const BUNDLE = "/etc/ssl/certs/ca-certificates.crt";
const IMAGE_BUNDLE = "/etc/ssl/certs/ca-certificates.image.crt";
const LOCAL_CAS = "/usr/local/share/ca-certificates";
const LOCAL_CA = `${LOCAL_CAS}/cloudflare-containers-ca.crt`;
const TRUST = `[ -e ${IMAGE_BUNDLE} ] || { cp ${BUNDLE} ${IMAGE_BUNDLE}.tmp && mv ${IMAGE_BUNDLE}.tmp ${IMAGE_BUNDLE}; } || exit 1
timeout 10 sh -c 'until grep -q "END CERTIFICATE" ${CA} 2>/dev/null; do sleep 0.1; done' || { echo "${CA} did not appear within 10 s" >&2; exit 1; }
mkdir -p ${LOCAL_CAS} && cp ${CA} ${LOCAL_CA}.tmp && mv ${LOCAL_CA}.tmp ${LOCAL_CA} || exit 1
cat ${IMAGE_BUNDLE} ${CA} >${BUNDLE}.tmp && mv ${BUNDLE}.tmp ${BUNDLE}`;
const COMMAND: ContainerExecOptions = {
	cwd: WORKSPACE,
	env: { HOME: "/root", NODE_EXTRA_CA_CERTS: CA, REQUESTS_CA_BUNDLE: BUNDLE, SSL_CERT_FILE: BUNDLE },
	stderr: "combined",
};
const DRAIN = 'cat -- "$1"; rm -f -- "$1"';
const BACKGROUND = 'mkdir -p /tmp/sandbox && setsid bash -lc "$1" >"$2" 2>&1 </dev/null & echo $!';

export const PORT_HEADER = "x-sandbox-port";
export const SESSION_HEADER = "x-sandbox-session";
export const PREVIEW_PROBLEM = "x-sandbox-preview";

export type PreviewProblem = "stopped" | "unreachable";

const STOPPED =
	"The sandbox behind this link has stopped. Ask the agent to start the server again and share a new link.";
const UNREACHABLE =
	"Nothing answered on this port in the sandbox. Ask the agent to check that the server runs and listens on 0.0.0.0.";

function problem(status: 502 | 503, kind: PreviewProblem, text: string): Response {
	return new Response(`${text}\n`, {
		status,
		headers: { "content-type": "text/plain; charset=utf-8", [PREVIEW_PROBLEM]: kind },
	});
}

const log = (fields: { event: string } & Record<string, unknown>) => console.log(JSON.stringify(fields));
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);

const encoder = new TextEncoder();
const utf8Length = (text: string) => encoder.encode(text).length;

type Ran = { exitCode: number; output: string; cutBytes: number };

function bytes(chunk: unknown): Uint8Array {
	if (chunk instanceof Uint8Array) return chunk;
	throw new TypeError("The container sent a stream chunk that is not bytes");
}

const seconds = (limit: number) => Math.min(MAX_SECONDS, Math.max(1, Math.round(limit) || 1));

function parentOf(path: string): string {
	const slash = path.lastIndexOf("/");
	return slash < 0 ? "." : slash === 0 ? "/" : path.slice(0, slash);
}

async function headAndTail(stream: ReadableStream | null): Promise<Omit<Ran, "exitCode">> {
	const decoder = new TextDecoder();
	let head = "";
	let recent: string[] = [];
	let oldest = 0;
	let recentLength = 0;
	let total = 0;
	const keep = (text: string) => {
		const room = Math.max(0, HEAD - head.length);
		head += text.slice(0, room);
		const rest = text.slice(room);
		if (rest === "") return;
		recent.push(rest);
		recentLength += rest.length;
		for (
			let first = recent[oldest];
			first !== undefined && recentLength - first.length >= TAIL;
			first = recent[oldest]
		) {
			recentLength -= first.length;
			oldest += 1;
		}
		if (oldest * 2 > recent.length) {
			recent = recent.slice(oldest);
			oldest = 0;
		}
	};
	if (stream !== null) {
		const reader = stream.getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			const chunk = bytes(value);
			total += chunk.byteLength;
			keep(decoder.decode(chunk, { stream: true }));
		}
	}
	keep(decoder.decode());
	const tail = recent.slice(oldest).join("").slice(-TAIL);
	const cutBytes = Math.max(0, total - utf8Length(head) - utf8Length(tail));
	return { output: cutBytes > 0 ? `${head}\n[${cutBytes} bytes cut]\n${tail}` : head + tail, cutBytes };
}

async function fileResult<T extends object>(
	run: () => Promise<{ session: Session } & T>,
): Promise<FileResult<T>> {
	try {
		return { ok: true, ...(await run()) };
	} catch (error) {
		if (SandboxFileError.is(error)) return { ok: false, error: error.message };
		throw error;
	}
}

export class UserSandbox extends DurableObject<Env> implements Sandbox {
	readonly #container: Container;
	readonly #files: Files;
	readonly #backups: DirectoryBackup;
	readonly #egress: Fetcher;
	#queue: Promise<unknown> = Promise.resolve();
	#starting: Promise<Session> | undefined;
	#inFlight = 0;
	#running: ExecProcess | undefined;
	#current: Session | undefined;
	#reading: Promise<Session | null> | undefined;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		const container = ctx.container;
		if (container === undefined)
			throw new Error("UserSandbox needs the container declared in wrangler.jsonc");
		const ownerId = ctx.id.name;
		if (ownerId === undefined) throw new Error("A UserSandbox must be addressed by its owner's user id");
		this.#container = container;
		this.#files = new Files(container);
		this.#backups = new DirectoryBackup(container, ctx.exports.DirectoryBackupGateway, {
			binding: "FILES",
			prefix: `sandbox/${ownerId}/`,
		});
		this.#egress = ctx.exports.SandboxEgress({ props: { ownerId } });
		if (container.running)
			void ctx.blockConcurrencyWhile(async () => {
				await this.#intercept();
				await container.setInactivityTimeout(INACTIVITY_MS);
			});
	}

	exec({ command, timeoutSeconds, background }: ExecInput): Promise<ExecResult> {
		return this.#call(() =>
			this.#serial(async () => {
				const session = await this.#session();
				const ran = background
					? await this.#background(command)
					: await this.#foreground(command, timeoutSeconds);
				await this.#saveIfDue(session);
				return { session, ...ran, saveError: this.#takeSaveError() };
			}),
		);
	}

	read(path: string): Promise<FileResult<{ text: string; cutBytes: number }>> {
		return this.#call(async () => {
			const found = await fileResult(async () => ({
				session: await this.#session(),
				stat: await this.#files.stat(path, IN_WORKSPACE),
			}));
			if (!found.ok) return found;
			const { session, stat } = found;
			if (stat.type !== "file") return { ok: false, error: `${path} is a ${stat.type}, not a file.` };
			const child = await this.#container.exec(["head", "-c", String(READ_BYTES), "--", path], COMMAND);
			const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exitCode]);
			if (exitCode !== 0) return { ok: false, error: output.trim() || `head exited with code ${exitCode}` };
			const text = output.slice(0, READ_LIMIT);
			return { ok: true, session, text, cutBytes: Math.max(0, Number(stat.size) - utf8Length(text)) };
		});
	}

	write(path: string, content: string): Promise<FileResult<object>> {
		return this.#call(() =>
			this.#serial(async () => {
				const written = await fileResult(async () => {
					const session = await this.#session();
					await this.#files.mkdir(parentOf(path), { ...IN_WORKSPACE, recursive: true });
					await this.#files.writeFile(path, content, IN_WORKSPACE);
					return { session };
				});
				if (written.ok) await this.#saveIfDue(written.session);
				return written;
			}),
		);
	}

	stop(): Promise<Stopped> {
		this.#running?.kill(15);
		return this.#serial(() => this.#saveAndStop("stop"));
	}

	async status(): Promise<{ session: Session | null; savedAt: number | null }> {
		return {
			session: this.#container.running ? await this.#marker() : null,
			savedAt: this.#saved().last?.at ?? null,
		};
	}

	override async fetch(request: Request): Promise<Response> {
		const port = Number(request.headers.get(PORT_HEADER));
		const sessionId = request.headers.get(SESSION_HEADER);
		const forwarded = new Request(request);
		forwarded.headers.delete(PORT_HEADER);
		forwarded.headers.delete(SESSION_HEADER);
		if (!this.#container.running) return problem(503, "stopped", STOPPED);
		const current = this.#current ?? (await this.#readCurrent());
		if (current === null || current.id !== sessionId) return problem(503, "stopped", STOPPED);
		await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
		try {
			return await this.#container.getTcpPort(port).fetch(forwarded);
		} catch (error) {
			log({ event: "sandbox_preview_failed", error: errorText(error).replace(/[0-9a-f]{40}/g, "<token>") });
			return problem(502, "unreachable", UNREACHABLE);
		}
	}

	override async alarm(): Promise<void> {
		try {
			if (this.#inFlight > 0 || !this.#container.running) return;
			await this.#serial(async () => {
				if (this.#inFlight === 0) await this.#saveAndStop("idle");
			});
		} catch (error) {
			log({ event: "sandbox_alarm_failed", error: errorText(error) });
			await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
		}
	}

	async #call<T>(run: () => Promise<T>): Promise<T> {
		this.#inFlight += 1;
		try {
			return await run();
		} finally {
			this.#inFlight -= 1;
			await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
		}
	}

	#serial<T>(run: () => Promise<T>): Promise<T> {
		const result = this.#queue.then(run);
		this.#queue = result.catch(() => undefined);
		return result;
	}

	#saved(): Saved {
		return this.ctx.storage.kv.get<Saved>(SAVED) ?? NOTHING_SAVED;
	}

	#store(saved: Saved): void {
		this.ctx.storage.kv.put(SAVED, saved);
	}

	#takeSaveError(): SaveProblem | null {
		const saved = this.#saved();
		if (saved.failed === null) return null;
		const { kind, error } = saved.failed;
		if (kind === "lost") this.#store({ ...saved, failed: null });
		return { kind, error };
	}

	#session(): Promise<Session> {
		this.#starting ??= this.#start().finally(() => {
			this.#starting = undefined;
		});
		return this.#starting;
	}

	#readCurrent(): Promise<Session | null> {
		this.#reading ??= this.#marker()
			.then((found) => {
				if (found !== null && this.#container.running) this.#current = found;
				return found;
			})
			.finally(() => {
				this.#reading = undefined;
			});
		return this.#reading;
	}

	async #start(): Promise<Session> {
		if (this.#container.running) {
			const found = await this.#marker();
			if (found !== null) {
				this.#current = found;
				return found;
			}
		} else {
			const image = this.#container.images.sandbox;
			if (image === undefined) throw new Error("wrangler.jsonc declares no sandbox image");
			this.#container.start({ image, instance: "basic", enableInternet: false });
			const saved = this.#saved();
			if (saved.failed?.kind === "failing")
				this.#store({ ...saved, failed: { ...saved.failed, kind: "lost" } });
		}
		await this.#intercept();
		await this.#trust();
		const { last } = this.#saved();
		if (last === null) await this.#files.mkdir(WORKSPACE, { recursive: true });
		else {
			const begin = Date.now();
			await this.#backups.restore(last.record);
			log({ event: "sandbox_restore", bytes: last.record.size, ms: Date.now() - begin });
		}
		await this.#files.mkdir(MARKER_DIR, { recursive: true });
		const session = { id: crypto.randomUUID(), startedAt: Date.now() };
		await this.#files.writeFile(MARKER, `${session.id} ${session.startedAt}\n`);
		await this.#container.setInactivityTimeout(INACTIVITY_MS);
		this.#current = session;
		return session;
	}

	async #intercept(): Promise<void> {
		await this.#backups.intercept();
		await this.#container.interceptAllOutboundHttp(this.#egress);
		await this.#container.interceptOutboundHttps("*", this.#egress);
	}

	async #trust(): Promise<void> {
		const child = await this.#container.exec(["sh", "-c", TRUST], { stderr: "combined" });
		const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exitCode]);
		if (exitCode !== 0) throw new Error(`The sandbox could not trust its egress CA: ${output.trim()}`);
	}

	async #marker(): Promise<Session | null> {
		try {
			const [, id, startedAt] = MARKER_LINE.exec(await (await this.#files.readFile(MARKER)).text()) ?? [];
			return id === undefined || startedAt === undefined ? null : { id, startedAt: Number(startedAt) };
		} catch (error) {
			if (SandboxFileError.is(error)) return null;
			throw error;
		}
	}

	async #saveIfDue(session: Session): Promise<void> {
		if (saveDue(this.#saved(), session.startedAt, Date.now())) await this.#save();
	}

	async #save(): Promise<SaveOutcome> {
		const begin = Date.now();
		let record: DirectoryBackupRecord;
		try {
			if (!this.#container.running || (await this.#marker()) === null) return { kind: "skipped" };
			record = await this.#backups.backup({ dir: WORKSPACE });
		} catch (error) {
			const message = errorText(error);
			this.#store(afterFailure(this.#saved(), message, Date.now()));
			log({ event: "sandbox_save_failed", error: message });
			return { kind: "failed", error: message };
		}
		const saved = afterSave(this.#saved(), record, Date.now());
		this.#store(saved);
		log({ event: "sandbox_save", bytes: record.size, ms: Date.now() - begin });
		for (const stale of saved.stale) {
			try {
				await this.#backups.delete(stale);
				const now = this.#saved();
				this.#store({ ...now, stale: now.stale.filter((old) => old.id !== stale.id) });
			} catch (error) {
				log({ event: "sandbox_delete_failed", error: errorText(error) });
			}
		}
		return { kind: "saved", bytes: record.size };
	}

	async #saveAndStop(reason: "stop" | "idle"): Promise<Stopped> {
		if (!this.#container.running) return { savedBytes: null, error: null };
		const saved = await this.#save();
		if (saved.kind === "failed" && !givenUp(this.#saved(), Date.now())) {
			await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
			return { savedBytes: null, error: saved.error };
		}
		await this.#container.destroy();
		this.#current = undefined;
		log({ event: "sandbox_stop", reason: saved.kind === "failed" ? "save_failed" : reason });
		return { savedBytes: saved.kind === "saved" ? saved.bytes : null, error: null };
	}

	async #run(argv: string[]): Promise<Ran> {
		const child = await this.#container.exec(argv, COMMAND);
		this.#running = child;
		try {
			const [captured, exitCode] = await Promise.all([headAndTail(child.stdout), child.exitCode]);
			return { exitCode, ...captured };
		} finally {
			if (this.#running === child) this.#running = undefined;
		}
	}

	async #foreground(command: string, timeoutSeconds: number): Promise<Ran> {
		const out = `/tmp/sandbox-${crypto.randomUUID()}.out`;
		const script = `exec >${out} 2>&1 </dev/null\n${command}`;
		const ran = await this.#run([
			"timeout",
			"--kill-after=5",
			String(seconds(timeoutSeconds)),
			"bash",
			"-lc",
			script,
		]);
		const captured = await this.#run(["sh", "-c", DRAIN, "sh", out]);
		return { ...captured, exitCode: ran.exitCode };
	}

	async #background(command: string): Promise<Ran> {
		const logFile = `/tmp/sandbox/${crypto.randomUUID()}.log`;
		const started = await this.#run(["sh", "-c", BACKGROUND, "sh", command, logFile]);
		if (started.exitCode !== 0) return started;
		return { exitCode: 0, output: `pid ${started.output.trim()}, log ${logFile}`, cutBytes: 0 };
	}
}
