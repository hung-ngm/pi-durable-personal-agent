import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import ts from "typescript";
import { configDefaults, defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { TEST_BINDINGS } from "./test/bindings.ts";
import durations from "./test/durations.json" with { type: "json" };

const SECONDS: Record<string, number> = durations;
const HEAVIEST = Math.max(...Object.values(SECONDS));

const byPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// A test file that test/durations.json does not list, one added or renamed since the last
// `bun scripts/test-durations.ts`, counts as the heaviest recorded file. Packed heaviest first, it
// lands on the emptiest shard, so a new slow file cannot push a full shard past a billed minute.
// All shards must agree on the weight, so it depends only on the table; the warning does not.
const warned = new Set<string>();
function unrecordedSeconds(file: string): number {
	if (!warned.has(file)) {
		warned.add(file);
		console.warn(
			`${file} is not in test/durations.json, so it counts as ${HEAVIEST}s. Run bun scripts/test-durations.ts.`,
		);
	}
	return HEAVIEST;
}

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

// Each shard packs the same sorted list the same way, so together the shards run each file once.
class DurationSequencer extends BaseSequencer {
	#path = (spec: TestSpecification) => path.relative(this.ctx.config.root, spec.moduleId);
	#seconds = (spec: TestSpecification) =>
		spec.project.name === "unit" ? 0 : (SECONDS[this.#path(spec)] ?? unrecordedSeconds(this.#path(spec)));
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

export default defineConfig(async () => ({
	resolve: {
		alias: {
			"@web": path.join(import.meta.dirname, "web/src"),
			"@shared": path.join(import.meta.dirname, "shared"),
		},
	},
	test: {
		sequence: { sequencer: DurationSequencer },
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
					include: ["test/**/*.test.ts"],
					exclude: [...configDefaults.exclude, "test/container/**"],
					setupFiles: ["./test/setup.ts"],
				},
			},
		],
	},
}));
