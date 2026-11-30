import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import ts from "typescript";
import { defineConfig } from "vitest/config";
import { TEST_BINDINGS } from "./test/bindings.ts";

// These tests drive a fake sandbox, so they read a copy of wrangler.jsonc with containers off. With them
// on, every test file first builds the sandbox image with Docker, about 8s on a CI runner (a2101cf). The
// copy sits next to wrangler.jsonc so its relative paths resolve the same way. The container tests in
// test/container/ run against wrangler.jsonc itself, from vitest.container.config.ts.
function wranglerWithoutContainers(): string {
	const source = path.join(import.meta.dirname, "wrangler.jsonc");
	const { config, error } = ts.parseConfigFileTextToJson(source, readFileSync(source, "utf8"));
	if (error !== undefined) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
	const copy = path.join(import.meta.dirname, ".wrangler.test.json");
	writeFileSync(copy, JSON.stringify({ ...config, dev: { ...config.dev, enable_containers: false } }));
	return copy;
}

export default defineConfig(async () => ({
	resolve: {
		alias: {
			"@web": path.join(import.meta.dirname, "web/src"),
			"@shared": path.join(import.meta.dirname, "shared"),
		},
	},
	test: {
		projects: [
			{
				extends: true,
				test: { name: "unit", include: ["src/**/*.test.ts", "web/src/**/*.test.ts"] },
			},
			{
				extends: true,
				plugins: [
					cloudflareTest({
						main: "./test/worker.ts",
						wrangler: { configPath: wranglerWithoutContainers() },
						miniflare: {
							bindings: {
								...TEST_BINDINGS,
								TEST_MIGRATIONS: await readD1Migrations(
									path.join(import.meta.dirname, "src/auth/migrations"),
								),
							},
						},
					}),
				],
				test: {
					name: "integration",
					include: ["test/integration/**/*.test.ts"],
					setupFiles: ["./test/setup.ts"],
				},
			},
		],
	},
}));
