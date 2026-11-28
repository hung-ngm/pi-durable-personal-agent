import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import ts from "typescript";
import { defineConfig } from "vitest/config";
import { TEST_BINDINGS } from "./test/bindings.ts";

// No test starts the Sandbox container, so the tests read a copy of wrangler.jsonc with containers off.
// With them on, every run first builds the Sandbox image with Docker, about 8s on a CI runner. The copy
// sits next to wrangler.jsonc so its relative paths resolve the same way. A test that needs the
// container can point back at wrangler.jsonc.
function wranglerWithoutContainers(): string {
	const source = path.join(import.meta.dirname, "wrangler.jsonc");
	const { config, error } = ts.parseConfigFileTextToJson(source, readFileSync(source, "utf8"));
	if (error !== undefined) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
	const copy = path.join(import.meta.dirname, ".wrangler.test.json");
	writeFileSync(copy, JSON.stringify({ ...config, dev: { ...config.dev, enable_containers: false } }));
	return copy;
}

export default defineConfig(async () => ({
	plugins: [
		cloudflareTest({
			main: "./test/worker.ts",
			wrangler: { configPath: wranglerWithoutContainers() },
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
