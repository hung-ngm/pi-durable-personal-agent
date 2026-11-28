import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { openDb } from "../src/agent/db";
import { addFact } from "../src/agent/memory/profile";
import { personalInfoSection, profileSection, workstreamsSection } from "../src/agent/memory/recall";
import { saveWorkstream } from "../src/agent/memory/workstreams";

const RUNS = 20;

it("builds the three memory sections with 100 workstreams and 100 facts", async () => {
	await runInDurableObject(env.USER_AGENT.getByName("memory-load"), async (_instance, state) => {
		const db = await openDb(state.storage);
		await db.run(
			"INSERT INTO personal_info (id, firstName, city) VALUES (1, 'Ada', 'Hanoi') ON CONFLICT (id) DO NOTHING",
		);
		for (let i = 0; i < 100; i++) {
			await addFact(db, `fact-${i}`, `Fact number ${i} about the owner, long enough to look real.`, i);
			await saveWorkstream(
				db,
				{
					id: `load-${i}`,
					expectedRevision: 0,
					content: {
						title: `Workstream ${i}`,
						objective: "A realistic objective for this piece of ongoing work.",
						status: i % 2 === 0 ? "active" : "waiting",
						notes: "n".repeat(2_000),
						nextStep: "Do the next thing.",
						sources: [],
					},
				},
				`load:${i}`,
				i,
			);
		}
	});
	const stub = env.USER_AGENT.getByName("memory-load");
	const timed = async (build: boolean) => {
		const started = performance.now();
		await runInDurableObject(stub, async (_instance, state) => {
			if (!build) return;
			const db = await openDb(state.storage);
			for (let run = 0; run < RUNS; run++)
				await Promise.all([
					personalInfoSection(db),
					profileSection(db),
					workstreamsSection(db, (text) => text),
				]);
		});
		return performance.now() - started;
	};
	const empty: number[] = [];
	const built: number[] = [];
	for (let round = 0; round < 5; round++) {
		empty.push(await timed(false));
		built.push(await timed(true));
	}
	const median = (values: number[]) => [...values].sort((a, b) => a - b)[2] ?? 0;
	const perBuild = (median(built) - median(empty)) / RUNS;
	console.log(
		`memory sections, 100 workstreams + 100 facts: ${RUNS} builds per call, call median ${median(built).toFixed(1)} ms, empty call median ${median(empty).toFixed(1)} ms, ${perBuild.toFixed(2)} ms per build`,
	);
	expect(median(built)).toBeGreaterThan(median(empty));
	expect(perBuild).toBeLessThan(10);
});
