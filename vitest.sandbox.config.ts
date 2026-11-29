import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { TEST_BINDINGS } from "./test/bindings.ts";

// The container tests read wrangler.jsonc itself, with containers on, so they need Docker. The first test
// waits for the plugin to build the sandbox image, which takes minutes on a Mac running amd64 under Rosetta.
export default defineConfig({
	plugins: [
		cloudflareTest({
			main: "./test/worker.ts",
			wrangler: { configPath: "./wrangler.jsonc" },
			miniflare: { bindings: { ...TEST_BINDINGS } },
		}),
	],
	test: {
		include: ["test/sandbox/**/*.test.ts"],
		testTimeout: 300_000,
		hookTimeout: 900_000,
	},
});
