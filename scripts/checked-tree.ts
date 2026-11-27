import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const git = (args: string[], env: Record<string, string> = {}) =>
	execFileSync("git", args, { encoding: "utf8", env: { ...process.env, ...env } }).trim();

function workingTree(): string {
	const dir = mkdtempSync(join(tmpdir(), "checked-tree-"));
	const index = { GIT_INDEX_FILE: join(dir, "index") };
	try {
		git(["add", "--all", "--", ".", ":(exclude,glob)**/*.md"], index);
		return git(["write-tree"], index);
	} finally {
		rmSync(dir, { recursive: true });
	}
}

function stagesOnlyMarkdown(): boolean {
	const staged = git(["diff", "--cached", "--name-only", "--no-renames", "-z", "HEAD"])
		.split("\0")
		.filter(Boolean);
	return staged.length > 0 && staged.every((file) => file.endsWith(".md"));
}

const record = git(["rev-parse", "--git-path", "checked-tree"]);
const command = process.argv[2];

if (command === "record") {
	writeFileSync(record, workingTree());
	console.log("check passed on this tree");
} else if (command === "verify") {
	if (stagesOnlyMarkdown()) process.exit(0);
	if (!existsSync(record) || readFileSync(record, "utf8") !== workingTree()) {
		console.error(
			"The working tree changed since `bun run check` last passed. Run `bun run check`, then commit. Markdown-only changes do not count.",
		);
		process.exit(1);
	}
} else {
	console.error("usage: bun scripts/checked-tree.ts record|verify");
	process.exit(2);
}
