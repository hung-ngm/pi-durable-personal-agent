import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

type FileResult = { name: string; startTime: number; endTime: number };
type Report = { testResults: FileResult[] };

const OUTPUT = "test/durations.json";
const dir = mkdtempSync(join(tmpdir(), "test-durations-"));
const reportPath = join(dir, "report.json");

try {
	execFileSync("bunx", ["vitest", "run", "--maxWorkers=1", "--reporter=json", `--outputFile=${reportPath}`], {
		stdio: "inherit",
	});
	const report = JSON.parse(readFileSync(reportPath, "utf8")) as Report;
	const files = [...report.testResults].sort((a, b) => a.startTime - b.startTime);
	const workerdStart = (file: FileResult, previous: FileResult) => file.startTime - previous.endTime;
	const laterStarts = files.slice(1).map((file, i) => workerdStart(file, files[i] ?? file));
	const medianStart = [...laterStarts].sort((a, b) => a - b)[Math.floor(laterStarts.length / 2)] ?? 0;
	const seconds = files
		.map((file, i) => {
			const previous = files[i - 1];
			const start = previous === undefined ? medianStart : workerdStart(file, previous);
			const total = (start + file.endTime - file.startTime) / 1000;
			return [relative(process.cwd(), file.name), Math.round(total * 10) / 10] as const;
		})
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	writeFileSync(OUTPUT, `${JSON.stringify(Object.fromEntries(seconds), null, "\t")}\n`);
	console.log(`Wrote the seconds of ${seconds.length} test files, workerd start included, to ${OUTPUT}.`);
} finally {
	rmSync(dir, { recursive: true });
}
