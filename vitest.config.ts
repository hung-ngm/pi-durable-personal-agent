import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { OWNER_TOKEN } from "./test/owner-token.ts";

export default defineConfig({
	plugins: [
		cloudflareTest({
			main: "./test/worker.ts",
			wrangler: { configPath: "./wrangler.jsonc" },
			miniflare: { bindings: { DEV_OWNER_TOKEN: OWNER_TOKEN } },
		}),
	],
	test: { include: ["test/**/*.test.ts"] },
});
