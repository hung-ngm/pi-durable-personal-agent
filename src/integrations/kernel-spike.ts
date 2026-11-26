import Kernel from "@onkernel/sdk";

type Line = Record<string, unknown>;

async function timed<T>(run: () => Promise<T>): Promise<{ ms: number; value?: T; error?: string }> {
	const started = performance.now();
	try {
		const value = await run();
		return { ms: Math.round(performance.now() - started), value };
	} catch (error) {
		return {
			ms: Math.round(performance.now() - started),
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

export async function kernelSpike(apiKey: string): Promise<Line[]> {
	const lines: Line[] = [];
	const log = (step: string, fields: Line) => {
		lines.push({ step, ...fields });
		console.log(JSON.stringify({ spike: "kernel", step, ...fields }));
	};
	const routed = new Kernel({ apiKey, maxRetries: 0 });
	const created = await timed(() =>
		routed.browsers.create({ stealth: true, headless: false, timeout_seconds: 30 }),
	);
	log("create", {
		ms: created.ms,
		error: created.error,
		baseUrl: created.value?.base_url?.replace(/\?.*/, ""),
	});
	const id = created.value?.session_id;
	if (id === undefined) return lines;
	try {
		const execute = (client: Kernel, code: string) =>
			timed(() => client.browsers.playwright.execute(id, { code, timeout_sec: 20 }, { maxRetries: 0 }));

		const direct = await execute(
			routed,
			"await page.goto('https://example.com'); return await page.title();",
		);
		log("execute routed to the browser", { ms: direct.ms, error: direct.error, result: direct.value });

		const control = new Kernel({ apiKey, maxRetries: 0 });
		const viaApi = await execute(control, "return page.url();");
		log("execute through api.onkernel.com", { ms: viaApi.ms, error: viaApi.error, result: viaApi.value });

		const warm = await execute(control, "return 1;");
		log("execute return 1 warm", { ms: warm.ms, error: warm.error, result: warm.value });

		const snapshot = await execute(control, "return await page.ariaSnapshot({ mode: 'ai' });");
		const tree = String(snapshot.value?.result ?? "");
		const ref = /\[ref=([a-z0-9]+)\]/.exec(
			tree.split("\n").find((line) => line.includes("paragraph")) ?? tree,
		)?.[1];
		log("snapshot", { ms: snapshot.ms, error: snapshot.error, ref, tree: tree.slice(0, 600) });
		if (ref !== undefined) {
			const resolve = (label: string) =>
				execute(control, `return await page.locator('aria-ref=${ref}').textContent({ timeout: 3000 });`).then(
					(result) => log(label, { ms: result.ms, error: result.error, result: result.value }),
				);
			await resolve("ref in the next request");
			await execute(
				control,
				"await page.evaluate(() => document.body.append(document.createElement('p'))); return 1;",
			);
			await resolve("ref after a sibling is added");
			await execute(
				control,
				"await page.evaluate(() => { document.body.innerHTML = document.body.innerHTML; }); return 1;",
			);
			await resolve("ref after the body is rebuilt");
			const again = await execute(control, "return await page.ariaSnapshot({ mode: 'ai' });");
			log("snapshot after rebuild", { ms: again.ms, tree: String(again.value?.result ?? "").slice(0, 400) });
		}

		await scheduler.wait(20_000);
		const afterIdle = await execute(control, "return 1;");
		log("execute after 20 s idle", { ms: afterIdle.ms, error: afterIdle.error, result: afterIdle.value });
		await scheduler.wait(28_000);
		const late = await execute(control, "return 1;");
		log("execute 28 s later, past a 30 s timeout that never restarted", {
			ms: late.ms,
			error: late.error,
			result: late.value,
		});
		const state = await timed(() => control.browsers.retrieve(id, { include_deleted: true }));
		log("retrieve", { error: state.error, deletedAt: state.value?.deleted_at ?? null });
	} finally {
		const deleted = await timed(() => routed.browsers.deleteByID(id));
		log("delete", { ms: deleted.ms, error: deleted.error });
	}
	return lines;
}
