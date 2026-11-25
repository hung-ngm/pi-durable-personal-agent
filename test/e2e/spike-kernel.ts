import { getJson, withSpikeWorker } from "./dev";
import type { KernelSpikeResult, Transport } from "./spike-worker";

const transports: Transport[] = ["fetch-upgrade", "websocket-ctor"];

await withSpikeWorker(async (base) => {
	for (const transport of transports) {
		try {
			const result = await getJson<KernelSpikeResult>(`${base}/spike/kernel?transport=${transport}`);
			console.log(result.cdpTitle);
			console.log(JSON.stringify(result));
		} catch (error) {
			console.log(JSON.stringify({ transport, error: String(error) }));
			process.exitCode = 1;
		}
	}
});
