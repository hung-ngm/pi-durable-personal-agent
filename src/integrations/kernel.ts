import Kernel, { APIError } from "@onkernel/sdk";

export type KernelError = "not_found" | "conflict" | "rate_limited" | "failed";

export type KernelResult<T> = { ok: true; value: T } | { ok: false; error: KernelError; detail: string };

export type KernelBrowser = { sessionId: string; profileWriter: boolean; deleted: boolean };

export type Executed = { success: true; result: unknown } | { success: false; error: string };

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
	liveView(sessionId: string, ttlSeconds: number): Promise<KernelResult<string>>;
};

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
		return { ok: false, error, detail: `HTTP ${cause.status ?? "error"}` };
	}
	return { ok: false, error: "failed", detail: cause instanceof Error ? cause.name : "network error" };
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

export function kernelClient(env: Pick<Env, "KERNEL_API_KEY">): Browsers {
	const kernel = new Kernel({
		apiKey: env.KERNEL_API_KEY,
		maxRetries: 2,
		fetch: (input, init) => fetch(input, init),
	});

	async function profileId(name: string): Promise<string> {
		const found = await kernel.profiles.retrieve(name).catch((cause: unknown) => {
			if (cause instanceof APIError && cause.status === 404) return undefined;
			throw cause;
		});
		if (found !== undefined) return found.id;
		const created = await kernel.profiles.create({ name }).catch((cause: unknown) => {
			if (cause instanceof APIError && cause.status === 409) return kernel.profiles.retrieve(name);
			throw cause;
		});
		return created.id;
	}

	return {
		create: (input) =>
			attempt(async () =>
				browser(
					await kernel.browsers.create({
						profile: { id: await profileId(input.profile), save_changes: input.saveChanges },
						stealth: true,
						headless: false,
						timeout_seconds: input.timeoutSeconds,
						...(input.startUrl === undefined ? {} : { start_url: input.startUrl }),
						...(input.viewport === undefined ? {} : { viewport: input.viewport }),
					}),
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
		execute: (sessionId, code, timeoutSeconds) =>
			attempt(async () => {
				const response = await kernel.browsers.playwright.execute(
					sessionId,
					{ code, timeout_sec: timeoutSeconds },
					{ maxRetries: 0, timeout: (timeoutSeconds + 15) * 1000 },
				);
				return response.success
					? { success: true, result: response.result }
					: { success: false, error: response.error ?? response.stderr ?? "the script failed" };
			}),
		liveView: (sessionId, ttlSeconds) =>
			attempt(
				async () =>
					(await kernel.browsers.liveView.create(sessionId, { scope: "control", ttl_seconds: ttlSeconds }))
						.url,
			),
	};
}
