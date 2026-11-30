import { spawnSync } from "node:child_process";

const git = (args: string[]) => spawnSync("git", args, { encoding: "utf8" });
const commit = (ref: string) => {
	const parsed = git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
	return parsed.status === 0 ? parsed.stdout.trim() : undefined;
};

function shippedBase(): string | undefined {
	const pushed = process.env.MIGRATION_BASE ?? "";
	if (pushed !== "" && !/^0+$/.test(pushed) && commit(pushed) !== undefined) return pushed;
	const main = commit("origin/main");
	if (main !== undefined && main !== commit("HEAD")) {
		const forked = git(["merge-base", main, "HEAD"]);
		if (forked.status === 0) return forked.stdout.trim();
	}
	if (commit("HEAD~1") !== undefined) return "HEAD~1";
	return process.env.CI === "true" ? undefined : "HEAD";
}

const shipped = shippedBase();
if (shipped === undefined) {
	console.error(
		"No shipped commit to diff migrations against. Set MIGRATION_BASE, or check out with fetch-depth: 0.",
	);
	process.exit(1);
}
const edited = git([
	"diff",
	"--name-only",
	"--find-renames=100%",
	"--diff-filter=DMT",
	shipped,
	"--",
	":(glob)**/migrations/*.sql",
]);
if (edited.status !== 0) {
	console.error(`git diff failed: ${edited.stderr}`);
	process.exit(1);
}
const files = edited.stdout.split("\n").filter(Boolean);
for (const file of files)
	console.error(
		`${file} changed or was removed after it shipped in ${shipped}. A deployed database has already run it. Add a new migration.`,
	);
if (files.length > 0) process.exit(1);
console.log("migrations: none changed since they shipped");
