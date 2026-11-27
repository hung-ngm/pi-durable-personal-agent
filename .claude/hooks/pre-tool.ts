import { basename } from "node:path";

type Call = { tool_name: string; tool_input: { command?: string; file_path?: string; path?: string } };
type Segment = string[];
type Heredoc = { delimiter: string; stripTabs: boolean };

const SECRET_FILE = /^(\.dev\.vars|\.env)(\.(?!example$)[\w.-]+)?$/;
const NAMES_SECRET_FILE = /\.dev\.vars(?!\.example)/;
const SECRET_FILE_COMMANDS = [
	["cut", "-d=", "-f1", ".dev.vars"],
	["grep", "^OWNER_EMAIL=", ".dev.vars"],
	["cp", ".dev.vars.example", ".dev.vars"],
];
const SHELLS = new Set(["sh", "bash", "zsh", "eval"]);
const GIT_OPTIONS_WITH_VALUE = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--config-env"]);
const CONFIG_READ_FLAGS = new Set(["--local", "--global", "--system", "--worktree", "--show-origin", "--show-scope"]);
const CONFIG_READS = [["KEY"], ["--get", "KEY"], ["--get-all", "KEY"], ["get", "KEY"], ["get", "--all", "KEY"]];

const SECRET_REFUSAL =
	".dev.vars holds secrets. Allowed: `cut -d= -f1 .dev.vars` for key names, `grep '^OWNER_EMAIL=' .dev.vars`, and `cp .dev.vars.example .dev.vars`. A commit message that names it goes in a file for `git commit -F`.";
const SKIP_REFUSAL =
	"The pre-commit hook proves `bun run check` passed on this tree. Run `bun run check`, then commit without skipping it.";

function deny(reason: string): never {
	console.error(reason);
	process.exit(2);
}

const program = (word: string | undefined) => basename(word ?? "");

function segments(text: string): Segment[] {
	const done: Segment[] = [];
	const open: { words: Segment; closer: string | undefined; quote: string | undefined }[] = [];
	const heredocs: Heredoc[] = [];
	let words: Segment = [];
	let word: string | undefined;
	let quote: string | undefined;
	let closer: string | undefined;
	let delimiterFor: boolean | undefined;
	let lineStart = 0;

	const endWord = () => {
		if (word === undefined) return;
		if (delimiterFor === undefined) words.push(word);
		else heredocs.push({ delimiter: word, stripTabs: delimiterFor });
		word = undefined;
		delimiterFor = undefined;
	};
	const endSegment = () => {
		endWord();
		if (words.length > 0) done.push(words);
		words = [];
	};
	const skipHeredocs = (from: number): number => {
		const fedToShell = done.slice(lineStart).some((segment) => segment.some((w) => SHELLS.has(program(w))));
		let at = from;
		for (const { delimiter, stripTabs } of heredocs.splice(0)) {
			const body: string[] = [];
			while (at < text.length) {
				const newline = text.indexOf("\n", at);
				const end = newline === -1 ? text.length : newline;
				const line = text.slice(at, end);
				at = end + 1;
				if ((stripTabs ? line.replace(/^\t+/, "") : line) === delimiter) break;
				body.push(line);
			}
			if (fedToShell) done.push(...segments(body.join("\n")));
		}
		return at - 1;
	};

	for (let i = 0; i < text.length; i++) {
		const c = text[i] as string;
		if (quote === "'") {
			if (c === "'") quote = undefined;
			else word += c;
		} else if (c === "\\" && text[i + 1] === "\n") i++;
		else if (c === "\\" && i + 1 < text.length) word = (word ?? "") + text[++i];
		else if ((c === "$" && text[i + 1] === "(") || (c === "`" && closer !== "`")) {
			endSegment();
			open.push({ words, closer, quote });
			closer = c === "`" ? "`" : ")";
			quote = undefined;
			if (c === "$") i++;
		} else if (c === closer && quote === undefined) {
			endSegment();
			({ words, closer, quote } = open.pop() as (typeof open)[number]);
		} else if (quote === '"') {
			if (c === '"') quote = undefined;
			else word += c;
		} else if (c === "'" || c === '"') {
			quote = c;
			word ??= "";
		} else if (c === "<" && text.startsWith("<<", i) && !text.startsWith("<<<", i)) {
			endWord();
			i++;
			delimiterFor = text[i + 1] === "-";
			if (delimiterFor) i++;
		} else if (c === "\n") {
			endSegment();
			if (heredocs.length > 0 && open.length === 0) i = skipHeredocs(i + 1);
			lineStart = done.length;
		} else if (";&|()".includes(c)) endSegment();
		else if (c === " " || c === "\t") {
			if (delimiterFor === undefined || word !== undefined) endWord();
		} else word = (word ?? "") + c;
	}
	endSegment();
	return done;
}

function nestedScripts(segment: Segment): string[] {
	const shell = segment.findIndex((w) => SHELLS.has(program(w)));
	if (shell === -1) return [];
	const args = segment.slice(shell + 1);
	if (program(segment[shell]) === "eval") return [args.join(" ")];
	const flag = args.findIndex((w) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w));
	const script = flag === -1 ? undefined : args[flag + 1];
	return script === undefined ? [] : [script];
}

function readsSecrets(segment: Segment): boolean {
	if (!segment.some((w) => NAMES_SECRET_FILE.test(w))) return false;
	const [name = "", ...rest] = segment;
	const inspectsFile =
		["ls", "test", "wc"].includes(name) &&
		rest.at(-1) === ".dev.vars" &&
		rest.slice(0, -1).every((w) => /^-[a-zA-Z]+$/.test(w));
	return !inspectsFile && !SECRET_FILE_COMMANDS.some((allowed) => allowed.join("\0") === segment.join("\0"));
}

function skipsCommitCheck(segment: Segment): boolean {
	const git = segment.findIndex((w) => program(w) === "git");
	if (git === -1) return false;
	const gitArgs = segment.slice(git + 1);
	let at = 0;
	while (at < gitArgs.length && (gitArgs[at] as string).startsWith("-"))
		at += GIT_OPTIONS_WITH_VALUE.has(gitArgs[at] as string) ? 2 : 1;
	const options = gitArgs.slice(0, at);
	const subcommand = gitArgs[at];
	const args = gitArgs.slice(at + 1);
	const configForm = args.filter((w) => !CONFIG_READ_FLAGS.has(w)).map((w) => (/^core\.hookspath$/i.test(w) ? "KEY" : w));
	return (
		options.some((w) => /^core\.hookspath=/i.test(w)) ||
		args.some((w) => w.length >= 6 && "--no-verify".startsWith(w)) ||
		(subcommand === "commit" && args.some((w) => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(w))) ||
		(subcommand === "config" &&
			configForm.includes("KEY") &&
			!CONFIG_READS.some((read) => read.join(" ") === configForm.join(" ")))
	);
}

function check(text: string) {
	for (const segment of segments(text)) {
		if (readsSecrets(segment)) deny(SECRET_REFUSAL);
		if (skipsCommitCheck(segment)) deny(SKIP_REFUSAL);
		for (const script of nestedScripts(segment)) check(script);
	}
}

const call = JSON.parse(await Bun.stdin.text()) as Call;
const { command, file_path, path } = call.tool_input;

for (const target of [file_path, path])
	if (target !== undefined && SECRET_FILE.test(basename(target)))
		deny(`${basename(target)} holds secrets. Do not open it. Name the keys you need and ask the owner to set them.`);

if (command !== undefined) check(command);
