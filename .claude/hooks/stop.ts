const input: { stop_hook_active?: boolean } = await Bun.stdin.json();
if (input.stop_hook_active === true) process.exit(0);

const status = Bun.spawnSync(["git", "status", "--porcelain", "--untracked-files=all"]).stdout.toString();
const changed = status
	.split("\n")
	.map((line) => line.slice(3))
	.filter((path) => path !== "" && !path.endsWith(".md") && !path.startsWith(".claude/skills/"));
if (changed.length === 0) process.exit(0);

const check = Bun.spawnSync(["bun", "run", "check:static"], { stdout: "pipe", stderr: "pipe" });
if (check.exitCode === 0) process.exit(0);
const output = `${check.stdout.toString()}${check.stderr.toString()}`.trim().split("\n").slice(-40).join("\n");
console.error(`bun run check:static failed on the working tree. Fix it before you stop.\n${output}`);
process.exit(2);
