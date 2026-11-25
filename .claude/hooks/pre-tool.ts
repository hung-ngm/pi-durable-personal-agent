import { basename } from "node:path";

type Call = { tool_name: string; tool_input: { command?: string; file_path?: string; path?: string } };

const SECRET_FILE = /^(\.dev\.vars|\.env)(\.(?!example$)[\w.-]+)?$/;
const SECRET_FILE_COMMANDS = [
	/^cut -d= -f1 \.dev\.vars$/,
	/^grep '\^OWNER_EMAIL=' \.dev\.vars$/,
	/^cp \.dev\.vars\.example \.dev\.vars$/,
	/^(ls|test -[ef]|wc -l)( -[a-zA-Z]+)* \.dev\.vars$/,
];
const SKIPS_COMMIT_CHECK = /\bgit\b[^;&|]*(\s--no-verify\b|\scommit\b[^;&|]*\s-[a-zA-Z]*n[a-zA-Z]*\b|core\.hooksPath)/;

function deny(reason: string): never {
	console.error(reason);
	process.exit(2);
}

const call = JSON.parse(await Bun.stdin.text()) as Call;
const { command, file_path, path } = call.tool_input;

for (const target of [file_path, path])
	if (target !== undefined && SECRET_FILE.test(basename(target)))
		deny(`${basename(target)} holds secrets. Do not open it. Name the keys you need and ask the owner to set them.`);

if (command !== undefined) {
	const readsSecrets = /\.dev\.vars(?!\.example)/.test(command);
	if (readsSecrets && !SECRET_FILE_COMMANDS.some((allowed) => allowed.test(command.trim())))
		deny(
			".dev.vars holds secrets. Allowed: `cut -d= -f1 .dev.vars` for key names, `grep '^OWNER_EMAIL=' .dev.vars`, and `cp .dev.vars.example .dev.vars`.",
		);
	if (SKIPS_COMMIT_CHECK.test(command))
		deny("The pre-commit hook proves `bun run check` passed on this tree. Run `bun run check`, then commit without skipping it.");
}
