import { getJson, withSpikeWorker } from "./dev";
import type { SandboxSpikeResult } from "./spike-worker";

await withSpikeWorker(async (base) => {
	const result = await getJson<SandboxSpikeResult>(`${base}/spike/sandbox`);
	console.log(result.cold.stdout.trim());
	console.log(JSON.stringify(result));
	if (result.cold.stdout.trim() !== "ok" || result.warm.stdout.trim() !== "ok") process.exitCode = 1;
});
