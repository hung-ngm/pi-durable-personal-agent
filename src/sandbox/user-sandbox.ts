import { DurableObject } from "cloudflare:workers";
import { Files, SandboxFileError } from "@cloudflare/sandbox";

export type Session = { id: string; startedAt: number };
export type ExecInput = { command: string; timeoutSeconds: number; background: boolean };
export type ExecResult = {
	session: Session;
	exitCode: number;
	output: string;
	cutBytes: number;
	saveError: string | null;
};
export type FileResult<T> = ({ ok: true; session: Session } & T) | { ok: false; error: string };
export type Sandbox = {
	exec(input: ExecInput): Promise<ExecResult>;
	read(path: string): Promise<FileResult<{ text: string; cutBytes: number }>>;
	write(path: string, content: string): Promise<FileResult<object>>;
	stop(): Promise<{ savedBytes: number | null; error: string | null }>;
	status(): Promise<{ session: Session | null; savedAt: number | null }>;
};

const IDLE_MS = 30 * 60 * 1000;
const WORKSPACE = "/workspace";
const MARKER_DIR = "/run/sandbox";
const MARKER = `${MARKER_DIR}/session`;
const MARKER_LINE = /^(\S+) (\d+)\n?$/;
const MAX_SECONDS = 600;
const HEAD = 3_000;
const TAIL = 9_000;
const READ_LIMIT = 12_000;
const IN_WORKSPACE = { cwd: WORKSPACE };
const COMMAND: ContainerExecOptions = { cwd: WORKSPACE, env: { HOME: "/root" }, stderr: "combined" };
const BACKGROUND = 'mkdir -p /tmp/sandbox && setsid bash -lc "$1" >"$2" 2>&1 </dev/null & echo $!';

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

async function firstCharacters(body: ReadableStream | null, limit: number): Promise<string> {
	if (body === null) return "";
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let text = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return (text + decoder.decode()).slice(0, limit);
		text += decoder.decode(bytes(value), { stream: true });
		if (text.length >= limit) {
			await reader.cancel();
			return text.slice(0, limit);
		}
	}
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
	#queue: Promise<unknown> = Promise.resolve();
	#starting: Promise<Session> | undefined;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		const container = ctx.container;
		if (container === undefined)
			throw new Error("UserSandbox needs the container declared in wrangler.jsonc");
		this.#container = container;
		this.#files = new Files(container);
		if (container.running) void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(IDLE_MS));
	}

	exec({ command, timeoutSeconds, background }: ExecInput): Promise<ExecResult> {
		return this.#serial(async () => {
			const session = await this.#session();
			const ran = background
				? await this.#background(command)
				: await this.#run([
						"timeout",
						"--kill-after=5",
						String(seconds(timeoutSeconds)),
						"bash",
						"-lc",
						command,
					]);
			return { session, ...ran, saveError: null };
		});
	}

	read(path: string): Promise<FileResult<{ text: string; cutBytes: number }>> {
		return fileResult(async () => {
			const session = await this.#session();
			const { size } = await this.#files.stat(path, IN_WORKSPACE);
			const file = await this.#files.readFile(path, IN_WORKSPACE);
			const text = await firstCharacters(file.body, READ_LIMIT);
			return { session, text, cutBytes: Math.max(0, Number(size) - utf8Length(text)) };
		});
	}

	write(path: string, content: string): Promise<FileResult<object>> {
		return this.#serial(() =>
			fileResult(async () => {
				const session = await this.#session();
				await this.#files.mkdir(parentOf(path), { ...IN_WORKSPACE, recursive: true });
				await this.#files.writeFile(path, content, IN_WORKSPACE);
				return { session };
			}),
		);
	}

	async stop(): Promise<{ savedBytes: number | null; error: string | null }> {
		if (this.#container.running) await this.#container.destroy();
		return { savedBytes: null, error: null };
	}

	async status(): Promise<{ session: Session | null; savedAt: number | null }> {
		return { session: this.#container.running ? await this.#marker() : null, savedAt: null };
	}

	#serial<T>(run: () => Promise<T>): Promise<T> {
		const result = this.#queue.then(run);
		this.#queue = result.catch(() => undefined);
		return result;
	}

	#session(): Promise<Session> {
		this.#starting ??= this.#start().finally(() => {
			this.#starting = undefined;
		});
		return this.#starting;
	}

	async #start(): Promise<Session> {
		if (!this.#container.running) {
			const image = this.#container.images.sandbox;
			if (image === undefined) throw new Error("wrangler.jsonc declares no sandbox image");
			this.#container.start({ image, instance: "basic", enableInternet: false });
		}
		const found = await this.#marker();
		if (found !== null) return found;
		await this.#files.mkdir(WORKSPACE, { recursive: true });
		await this.#files.mkdir(MARKER_DIR, { recursive: true });
		const session = { id: crypto.randomUUID(), startedAt: Date.now() };
		await this.#files.writeFile(MARKER, `${session.id} ${session.startedAt}\n`);
		await this.#container.setInactivityTimeout(IDLE_MS);
		return session;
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

	async #run(argv: string[]): Promise<Ran> {
		const child = await this.#container.exec(argv, COMMAND);
		const [captured, exitCode] = await Promise.all([headAndTail(child.stdout), child.exitCode]);
		return { exitCode, ...captured };
	}

	async #background(command: string): Promise<Ran> {
		const log = `/tmp/sandbox/${crypto.randomUUID()}.log`;
		const started = await this.#run(["sh", "-c", BACKGROUND, "sh", command, log]);
		if (started.exitCode !== 0) return started;
		return { exitCode: 0, output: `pid ${started.output.trim()}, log ${log}`, cutBytes: 0 };
	}
}
