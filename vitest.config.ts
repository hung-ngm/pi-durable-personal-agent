import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { TEST_BINDINGS } from "./test/bindings.ts";

export default defineConfig(async () => ({
	plugins: [
		cloudflareTest({
			main: "./test/worker.ts",
			wrangler: { configPath: "./wrangler.jsonc" },
			miniflare: {
				bindings: {
					...TEST_BINDINGS,
					TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, "migrations")),
				},
			},
		}),
	],
	resolve: { alias: { "@web": path.join(import.meta.dirname, "web/src") } },
	test: { include: ["test/**/*.test.ts"], setupFiles: ["./test/setup.ts"] },
}));
