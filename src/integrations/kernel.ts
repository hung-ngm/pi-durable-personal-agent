import type { JsonValue } from "@earendil-works/chord/json";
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
	unknown,
	type Validator,
} from "@earendil-works/pi-schema";
import Kernel, { APIError } from "@onkernel/sdk";
import type { ComputerBatchParams } from "@onkernel/sdk/resources/browsers/computer";
import { toBase64 } from "../lib/encoding";
import {
	ACT_SCRIPT,
	FILL_SCRIPT,
	IMAGE_SCRIPT,
	MASK_ADD_SCRIPT,
	MASK_REMOVE_SCRIPT,
	PROBE_SCRIPT,
	SNAPSHOT_SCRIPT,
} from "./kernel-scripts";

export type KernelError = "not_found" | "conflict" | "rate_limited" | "failed";

export type KernelResult<T> = { ok: true; value: T } | { ok: false; error: KernelError; detail: string };

export type KernelBrowser = { sessionId: string; profileWriter: boolean; deleted: boolean };

export type Executed = { success: true; value: unknown; url?: string } | { success: false; error: string };

export type Scripted<T> =
	| { success: true; value: T; url?: string }
	| { success: false; error: string }
	| { success: "unexpected"; url?: string };

const PAGE = obj({ title: str(), snapshot: str() });

const SCRIPT_TABLE = {
	snapshot: { body: SNAPSHOT_SCRIPT, result: compile(PAGE) },
	act: {
		body: ACT_SCRIPT,
		result: compile(
			obj({
				outcome: oneOf(["done", "stale", "failed"]),
				error: nullable(str()),
				successor: union([PAGE, obj({ error: str() })]),
			}),
		),
	},
	probe: {
		body: PROBE_SCRIPT,
		result: compile(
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
	},
	fill: {
		body: FILL_SCRIPT,
		result: compile(
			obj({ filledClaims: arr(str()), success: bool(), reason: opt(oneOf(["origin", "frame"])) }),
		),
	},
	image: {
		body: IMAGE_SCRIPT,
		result: compile(
			union([
				obj({ found: lit(false) }),
				obj({ found: lit(true), image: lit(false) }),
				obj({ found: lit(true), status: int(), mediaType: str(), data: str() }),
			]),
		),
	},
	maskAdd: { body: MASK_ADD_SCRIPT, result: compile(unknown()) },
	maskRemove: { body: MASK_REMOVE_SCRIPT, result: compile(unknown()) },
};

export type ScriptName = keyof typeof SCRIPT_TABLE;

export type ScriptValue<N extends ScriptName> =
	(typeof SCRIPT_TABLE)[N]["result"] extends Validator<infer T> ? T : never;

const SCRIPTS: { [N in ScriptName]: { body: string; result: Validator<ScriptValue<N>> } } = SCRIPT_TABLE;

export type ComputerAction = ComputerBatchParams.Action;

export type Region = { x: number; y: number; width: number; height: number };

export type Screenshot = { data: string; mimeType: string };

export type CreateBrowser = {
	profile: string;
	saveChanges: boolean;
	startUrl?: string;
	timeoutSeconds: number;
	viewport?: { width: number; height: number };
};

export type Browsers = {
	create(input: CreateBrowser): Promise<KernelResult<KernelBrowser>>;
	get(sessionId: string): Promise<KernelResult<KernelBrowser>>;
	activeWriter(profile: string): Promise<KernelResult<string | null>>;
	resize(
		sessionId: string,
		viewport: { width: number; height: number },
	): Promise<KernelResult<KernelBrowser>>;
	delete(sessionId: string): Promise<KernelResult<null>>;
	execute(sessionId: string, code: string, timeoutSeconds: number): Promise<KernelResult<Executed>>;
	script<N extends ScriptName>(
		sessionId: string,
		name: N,
		input: JsonValue,
		timeoutSeconds: number,
	): Promise<KernelResult<Scripted<ScriptValue<N>>>>;
	computer(sessionId: string, actions: ComputerAction[]): Promise<KernelResult<null>>;
	screenshot(sessionId: string, region?: Region): Promise<KernelResult<Screenshot>>;
	readClipboard(sessionId: string): Promise<KernelResult<string>>;
	writeClipboard(sessionId: string, text: string): Promise<KernelResult<null>>;
	mousePosition(sessionId: string): Promise<KernelResult<{ x: number; y: number }>>;
	liveView(sessionId: string, ttlSeconds: number): Promise<KernelResult<string>>;
};

const DETAIL_LIMIT = 300;

function failure(cause: unknown): { ok: false; error: KernelError; detail: string } {
	if (cause instanceof APIError) {
		const error: KernelError =
			cause.status === 404
				? "not_found"
				: cause.status === 409
					? "conflict"
					: cause.status === 429
						? "rate_limited"
						: "failed";
		const prefix = `${cause.status} `;
		const said = cause.message.startsWith(prefix) ? cause.message.slice(prefix.length) : cause.message;
		const detail = cause.status === undefined ? said : `HTTP ${cause.status}: ${said}`;
		return { ok: false, error, detail: detail.slice(0, DETAIL_LIMIT) };
	}
	const detail = cause instanceof Error ? `${cause.name}: ${cause.message}` : "network error";
	return { ok: false, error: "failed", detail: detail.slice(0, DETAIL_LIMIT) };
}

async function attempt<T>(run: () => Promise<T>): Promise<KernelResult<T>> {
	try {
		return { ok: true, value: await run() };
	} catch (cause) {
		return failure(cause);
	}
}

const browser = (value: {
	session_id: string;
	profile_save_changes?: boolean;
	deleted_at?: string | null;
}): KernelBrowser => ({
	sessionId: value.session_id,
	profileWriter: value.profile_save_changes === true,
	deleted: value.deleted_at !== undefined && value.deleted_at !== null,
});

function kernelPath(input: string | URL | Request): string {
	const url = new URL(input instanceof Request ? input.url : input);
	return url.pathname.replace(/^(\/browsers\/)[^/]+/, "$1:id").replace(/^(\/profiles\/)[^/]+/, "$1:name");
}

export type KernelCall = { kernel: string; status: number; ms: number };

const Envelope = compile(obj({ value: unknown(), url: opt(str()) }));

const enveloped = (code: string) =>
	`const value = await (async () => {\n${code}\n})();\nreturn { value: value === undefined ? null : value, url: page.url() };`;

export function kernelClient(env: Pick<Env, "KERNEL_API_KEY">, timed: (call: KernelCall) => void): Browsers {
	const kernel = new Kernel({
		apiKey: env.KERNEL_API_KEY,
		maxRetries: 2,
		fetch: async (input, init) => {
			const started = performance.now();
			const response = await fetch(input, init);
			timed({
				kernel: `${init?.method ?? "GET"} ${kernelPath(input)}`,
				status: response.status,
				ms: Math.round(performance.now() - started),
			});
			return response;
		},
	});

	async function lookupProfile(name: string): Promise<string> {
		const found = await kernel.profiles.retrieve(name).catch((cause: unknown) => {
			if (cause instanceof APIError && cause.status === 404) return undefined;
			throw cause;
		});
		if (found !== undefined) return found.id;
		const created = await kernel.profiles.create({ name }, { maxRetries: 0 }).catch((cause: unknown) => {
			if (cause instanceof APIError && cause.status === 409) return kernel.profiles.retrieve(name);
			throw cause;
		});
		return created.id;
	}

	const profiles = new Map<string, Promise<string>>();

	function profileId(name: string): Promise<string> {
		const cached = profiles.get(name);
		if (cached !== undefined) return cached;
		const looked = lookupProfile(name);
		profiles.set(name, looked);
		looked.catch(() => profiles.delete(name));
		return looked;
	}

	const execute = (sessionId: string, code: string, timeoutSeconds: number) =>
		attempt(async (): Promise<Executed> => {
			const response = await kernel.browsers.playwright.execute(
				sessionId,
				{ code: enveloped(code), timeout_sec: timeoutSeconds },
				{ maxRetries: 0, timeout: (timeoutSeconds + 15) * 1000 },
			);
			if (!response.success)
				return { success: false, error: response.error ?? response.stderr ?? "the script failed" };
			if (!Envelope.check(response.result))
				return { success: false, error: "Kernel returned the script result without its envelope." };
			const { value, url } = response.result;
			return url === undefined ? { success: true, value } : { success: true, value, url };
		});

	return {
		create: (input) =>
			attempt(async () =>
				browser(
					await kernel.browsers.create(
						{
							profile: { id: await profileId(input.profile), save_changes: input.saveChanges },
							stealth: true,
							headless: false,
							telemetry: { enabled: false },
							start_replay: false,
							timeout_seconds: input.timeoutSeconds,
							...(input.startUrl === undefined ? {} : { start_url: input.startUrl }),
							...(input.viewport === undefined ? {} : { viewport: input.viewport }),
						},
						{ maxRetries: 0 },
					),
				),
			),
		get: (sessionId) => attempt(async () => browser(await kernel.browsers.retrieve(sessionId))),
		activeWriter: (profile) =>
			attempt(async () => {
				const id = await profileId(profile);
				for await (const active of kernel.browsers.list({ query: id, status: "active" }))
					if (active.profile?.id === id && active.profile_save_changes === true) return active.session_id;
				return null;
			}),
		resize: (sessionId, viewport) =>
			attempt(async () => browser(await kernel.browsers.update(sessionId, { viewport }))),
		delete: async (sessionId) => {
			const deleted = await attempt(() => kernel.browsers.deleteByID(sessionId));
			return !deleted.ok && deleted.error !== "not_found" ? deleted : { ok: true, value: null };
		},
		execute,
		script: async (sessionId, name, input, timeoutSeconds) => {
			const { body, result } = SCRIPTS[name];
			const executed = await execute(
				sessionId,
				`const input = ${JSON.stringify(input)};\n${body}`,
				timeoutSeconds,
			);
			if (!executed.ok) return executed;
			if (!executed.value.success) return { ok: true, value: executed.value };
			const { value, url } = executed.value;
			const at = url === undefined ? {} : { url };
			return {
				ok: true,
				value: result.check(value) ? { success: true, value, ...at } : { success: "unexpected", ...at },
			};
		},
		computer: (sessionId, actions) =>
			attempt(async () => {
				await kernel.browsers.computer.batch(sessionId, { actions }, { maxRetries: 0 });
				return null;
			}),
		screenshot: (sessionId, region) =>
			attempt(async () => {
				const response = await kernel.browsers.computer.captureScreenshot(
					sessionId,
					region === undefined ? {} : { region },
				);
				return {
					data: toBase64(new Uint8Array(await response.arrayBuffer())),
					mimeType: response.headers.get("Content-Type")?.split(";")[0] ?? "image/png",
				};
			}),
		readClipboard: (sessionId) =>
			attempt(async () => (await kernel.browsers.computer.readClipboard(sessionId)).text),
		writeClipboard: (sessionId, text) =>
			attempt(async () => {
				await kernel.browsers.computer.writeClipboard(sessionId, { text }, { maxRetries: 0 });
				return null;
			}),
		mousePosition: (sessionId) =>
			attempt(async () => {
				const { x, y } = await kernel.browsers.computer.getMousePosition(sessionId);
				return { x, y };
			}),
		liveView: (sessionId, ttlSeconds) =>
			attempt(
				async () =>
					(await kernel.browsers.liveView.create(sessionId, { scope: "control", ttl_seconds: ttlSeconds }))
						.url,
			),
	};
}
