import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import ts from "typescript";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { TEST_BINDINGS } from "./test/bindings.ts";
import durations from "./test/durations.json" with { type: "json" };

const SECONDS: Record<string, number> = durations;
const MEDIAN = Object.values(SECONDS).sort((a, b) => a - b)[Math.floor(Object.keys(SECONDS).length / 2)] ?? 4;

const byPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// Each shard packs the same sorted list the same way, so together the shards run each file once.
class DurationSequencer extends BaseSequencer {
	#path = (spec: TestSpecification) => path.relative(this.ctx.config.root, spec.moduleId);
	#seconds = (spec: TestSpecification) => SECONDS[this.#path(spec)] ?? MEDIAN;
	#heaviestFirst = (files: TestSpecification[]) =>
		[...files].sort((a, b) => this.#seconds(b) - this.#seconds(a) || byPath(this.#path(a), this.#path(b)));

	override async shard(files: TestSpecification[]) {
		const { index, count } = this.ctx.config.shard ?? { index: 1, count: 1 };
		const shards = Array.from({ length: count }, () => ({ seconds: 0, files: [] as TestSpecification[] }));
		for (const spec of this.#heaviestFirst(files)) {
			const lightest = shards.reduce((min, shard) => (shard.seconds < min.seconds ? shard : min));
			lightest.seconds += this.#seconds(spec);
			lightest.files.push(spec);
		}
		return shards[index - 1]?.files ?? [];
	}

	override async sort(files: TestSpecification[]) {
		return this.#heaviestFirst(files);
	}
}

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
	test: {
		include: ["test/**/*.test.ts"],
		setupFiles: ["./test/setup.ts"],
		sequence: { sequencer: DurationSequencer },
	},
}));
