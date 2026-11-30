import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { TEST_BINDINGS } from "./test/bindings.ts";

// The container tests read wrangler.jsonc itself, with containers on, so they need Docker. The first test
// waits for the plugin to build the sandbox image, which takes minutes on a Mac running amd64 under Rosetta.
// D1 gets the sign-in tables, because a preview request finds the owner there.
export default defineConfig(async () => ({
	plugins: [
		cloudflareTest({
			main: "./test/worker.ts",
			wrangler: { configPath: "./wrangler.jsonc" },
			miniflare: {
				bindings: {
					...TEST_BINDINGS,
					TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, "src/auth/migrations")),
				},
			},
		}),
	],
	test: {
		include: ["test/container/**/*.test.ts"],
		setupFiles: ["./test/setup.ts"],
		testTimeout: 300_000,
		hookTimeout: 900_000,
	},
}));
