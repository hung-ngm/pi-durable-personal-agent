import { describe, expect, test } from "bun:test";

const HOOK = `${import.meta.dir}/pre-tool.ts`;

function refuses(command: string): boolean {
	const run = Bun.spawnSync(["bun", HOOK], {
		stdin: Buffer.from(JSON.stringify({ tool_name: "Bash", tool_input: { command } })),
	});
	if (run.exitCode !== 0 && run.exitCode !== 2) throw new Error(run.stderr.toString());
	return run.exitCode === 2;
}

const ALLOWED = {
	"heredoc that names git, a commit and gh flags, then grep -n": [
		"cd .claude/skills/verify-personal-agent && python3 - <<'EOF'",
		"s = open('SKILL.md').read().replace('x', 'Wait for the run of `git rev-parse HEAD`: `gh run list --commit <sha> --json status,conclusion`. Last proved at commit `7a57a4b`.')",
		"EOF",
		'grep -n "Last proved" SKILL.md',
	].join("\n"),
	"git commit on one line, git log -n on the next": "git commit -F msg.txt\ngit log -n 1",
	"inline commit message that names the skips": 'git commit -m "hook: refuse --no-verify, commit -n and core.hooksPath"',
	"read-only git config core.hooksPath": "git config core.hooksPath",
	"read-only git config --get core.hooksPath": "git config --get core.hooksPath",
	"key names after a cd": "cd /repo && cut -d= -f1 .dev.vars",
	"heredoc into a doc that names .dev.vars": "cat > notes.md <<'EOF'\nKeys live in .dev.vars.\nEOF",
	"commit message that quotes the secret file rule in a heredoc": [
		"cat > /tmp/msg <<'EOF'",
		"hook: let `cut -d= -f1 .dev.vars` follow a cd",
		"EOF",
		"git commit -F /tmp/msg",
	].join("\n"),
	".dev.vars.example": "cat .dev.vars.example",
	"key names piped on": "cut -d= -f1 .dev.vars | sort",
	"git log -n": "git log --oneline -n 5",
};

const REFUSED = {
	"--no-verify": "git commit --no-verify -m x",
	"--no-verify after a cd": "cd /repo && git commit -m x --no-verify",
	"abbreviated --no-verify": "git commit --no-veri -m x",
	"commit -n": "git commit -n -m x",
	"commit -anm": "git commit -anm x",
	"push --no-verify": "git push --no-verify",
	"-c core.hooksPath": "git -c core.hooksPath=/dev/null commit -m x",
	"-c core.hookspath in any case": "git -c core.hookspath=/dev/null commit -m x",
	"set core.hooksPath": "git config core.hooksPath /dev/null",
	"set core.hooksPath with a scope": "git config --local core.hooksPath /dev/null",
	"set core.hooksPath, new syntax": "git config set core.hooksPath /dev/null",
	"unset core.hooksPath": "git config --unset core.hooksPath",
	"skip on a later line": "echo ok\ngit commit -n -m x",
	"skip inside $()": 'echo "$(git commit -n -m x)"',
	"skip inside backticks": "echo `git commit --no-verify -m x`",
	"skip inside bash -c": 'bash -c "git commit -n -m x"',
	"skip inside eval": "eval 'git commit -n -m x'",
	"skip in a heredoc fed to a shell": "bash <<'EOF'\ngit commit --no-verify -m x\nEOF",
	"skip in a heredoc piped to a shell": "cat <<'EOF' | sh\ngit commit -n -m x\nEOF",
	"skip through env": "env FOO=1 git commit -n -m x",
	"skip after a quoted <<": 'echo "<<X"\ngit commit -n -m x\nX',
	"skip across a line continuation": "git \\\ncommit -n -m x",
	"cat .dev.vars": "cat .dev.vars",
	"cat .dev.vars after allowed key names": "cut -d= -f1 .dev.vars && cat .dev.vars",
	"cat .dev.vars after a cd": "cd /repo && cat .dev.vars",
	".dev.vars inside $()": 'echo "$(cat .dev.vars)"',
	".dev.vars as a redirect": "grep KEY <.dev.vars",
	".dev.vars in a heredoc fed to a shell": "sh <<EOF\ncat .dev.vars\nEOF",
	".dev.vars with a path": "cat ./.dev.vars",
	"cut with more fields": "cut -d= -f1,2 .dev.vars",
};

describe("pre-tool hook allows", () => {
	for (const [name, command] of Object.entries(ALLOWED)) test(name, () => expect(refuses(command)).toBe(false));
});

describe("pre-tool hook refuses", () => {
	for (const [name, command] of Object.entries(REFUSED)) test(name, () => expect(refuses(command)).toBe(true));
});
