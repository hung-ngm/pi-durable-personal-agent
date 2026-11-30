import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import ts from "typescript";

const ROOTS = ["src", "shared", "test", "web/src", "scripts"];
const ALLOW_FILE = "scripts/guard-allow.json";
const STEP_LABEL = /(^|_)[sS]\d+[a-z]?(_|$)|^[sS]\d+[a-z]?[A-Z]/;
const EXACT_VERSION = /^\d+\.\d+\.\d+$/;
const DURABLE_OBJECT_SCHEMA = "src/agent/db.ts";
const D1_MIGRATIONS = "migrations";
const EFFECT_HOOKS = new Set(["useEffect", "useLayoutEffect", "useInsertionEffect"]);
const HTML_SINKS = new Set([
	"dangerouslySetInnerHTML",
	"innerHTML",
	"outerHTML",
	"insertAdjacentHTML",
	"srcDoc",
]);
const WEB_ENTRY = "web/src/main.tsx";
const RAW_ELEMENTS = new Set(["button", "input", "select", "textarea", "table"]);
const SHADCN_UI = "web/src/components/ui/";
const CONTRACTS = "shared/contracts";
const SANDBOX = "src/sandbox/";
const SECRET_NAME = /^[A-Z0-9_]*(TOKEN|SECRET|KEY)$/;

type Allow = {
	comments: Record<string, string[]>;
	casts: Record<string, number>;
	migrations: Record<string, string>;
};
type Violation = { file: string; line: number; message: string };
type Layer = { from: string; mayNotImport: string[]; why: string; except?: string[]; types?: true };
type Site = { what: string; only: string[]; why: string; matches: (node: ts.Node) => boolean };

const PURE_RULES_MAY_NOT_IMPORT = [
	"cloudflare:",
	"src/worker",
	"src/http/",
	"src/auth/",
	"src/channels/",
	"src/agent/user-agent",
	"src/agent/runtime",
	"src/agent/reply",
	"src/agent/tools/",
];

const LAYERS: Layer[] = [
	{ from: "src/", mayNotImport: ["test/", "web/"], why: "The Worker never depends on tests or the web app." },
	{
		from: "web/src/",
		mayNotImport: ["src/"],
		why: "Shared Worker and Web types belong in shared/contracts.ts.",
		types: true,
	},
	{
		from: "shared/",
		mayNotImport: ["src/", "web/", "test/", "cloudflare:"],
		why: "Shared code runs in both the Worker and the browser, so it depends on neither.",
		types: true,
	},
	{
		from: "src/agent/memory/",
		mayNotImport: PURE_RULES_MAY_NOT_IMPORT,
		why: "Memory rules are plain functions over Db.",
	},
	{
		from: "src/agent/routines/",
		mayNotImport: PURE_RULES_MAY_NOT_IMPORT,
		why: "Routine rules are plain functions over Db.",
	},
	{
		from: "src/agent/vault/",
		mayNotImport: PURE_RULES_MAY_NOT_IMPORT,
		why: "Vault rules are plain functions over Db and a key.",
	},
	{
		from: "src/agent/sandbox/",
		mayNotImport: PURE_RULES_MAY_NOT_IMPORT,
		why: "Sandbox rules are plain functions over Db.",
	},
	{
		from: SANDBOX,
		mayNotImport: [
			"src/agent/",
			"src/worker",
			"src/http/",
			"src/auth/",
			"src/channels/",
			"src/integrations/",
		],
		why: "The sandbox owns the container and never reaches the vault or a secret. Its one path to the agent is SandboxEgress in src/sandbox/egress.ts, which hands each outbound request to UserAgent through the USER_AGENT binding, not an import.",
	},
	{
		from: "src/",
		except: ["src/agent/vault/"],
		mayNotImport: ["src/agent/vault/crypto"],
		why: "Only the vault store encrypts and decrypts.",
	},
	{
		from: "src/agent/",
		mayNotImport: ["src/worker", "src/http/", "src/agent/user-agent"],
		why: "The agent never depends on the Worker entry, its HTTP routes, or the Durable Object class that hosts it.",
	},
	{
		from: "src/agent/tools/",
		mayNotImport: [
			"cloudflare:",
			"src/worker",
			"src/http/",
			"src/auth/",
			"src/channels/",
			"src/integrations/",
			"src/agent/user-agent",
			"src/agent/runtime",
		],
		why: "A tool reaches the outside only through AgentDeps, which src/agent/runtime.ts builds.",
	},
	{
		from: "src/integrations/",
		mayNotImport: ["src/worker", "src/http/", "src/channels/", "src/agent/"],
		why: "A client for an outside service knows nothing about the agent.",
	},
	{
		from: "src/channels/",
		mayNotImport: ["src/worker", "src/http/", "src/auth/", "src/agent/"],
		why: "A channel carries messages and knows nothing about the agent.",
	},
	{
		from: "src/auth/",
		mayNotImport: ["src/worker", "src/http/", "src/channels/", "src/agent/"],
		why: "Sign-in knows nothing about the agent.",
	},
];

const SECRET_TYPES = new Set(["VaultPayload", "AddVaultItem"]);

const named = (node: ts.Node, object: string, property: string) =>
	ts.isPropertyAccessExpression(node) &&
	ts.isIdentifier(node.expression) &&
	node.expression.text === object &&
	node.name.text === property;

const calls = (node: ts.Node, methods: string[]) =>
	ts.isCallExpression(node) &&
	ts.isPropertyAccessExpression(node.expression) &&
	methods.includes(node.expression.name.text);

function accessName(node: ts.Node): string | undefined {
	if (ts.isPropertyAccessExpression(node)) return node.name.text;
	if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression))
		return node.argumentExpression.text;
	if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
		const key = node.propertyName ?? node.name;
		return ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : undefined;
	}
	return undefined;
}

const reads = (node: ts.Node, test: (name: string) => boolean) => {
	const name = accessName(node);
	return name !== undefined && test(name);
};

const isCtx = (node: ts.Node) =>
	(ts.isIdentifier(node) && node.text === "ctx") ||
	(ts.isPropertyAccessExpression(node) &&
		node.expression.kind === ts.SyntaxKind.ThisKeyword &&
		node.name.text === "ctx");

function readsOffCtx(node: ts.Node, property: string): boolean {
	if (accessName(node) !== property) return false;
	if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
		return isCtx(node.expression);
	const declaration = node.parent.parent;
	return (
		ts.isVariableDeclaration(declaration) &&
		declaration.initializer !== undefined &&
		isCtx(declaration.initializer)
	);
}

const mentions = (node: ts.Node, names: string[]) =>
	reads(node, (name) => names.includes(name)) ||
	(ts.isIdentifier(node) &&
		names.includes(node.text) &&
		!(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) &&
		!(ts.isBindingElement(node.parent) && ts.isObjectBindingPattern(node.parent.parent)));

const SITES: Site[] = [
	{
		what: "a signal() call",
		only: ["src/agent/user-agent.ts"],
		why: "Pi does not check who sends a signal. UserAgent.receive refuses anyone but the owner before it signals.",
		matches: (node) => calls(node, ["signal"]),
	},
	{
		what: "the D1 binding",
		only: ["src/http/", "src/auth/", "src/agent/runtime.ts"],
		why: "D1 holds only the sign-in tables and the Telegram link. User state lives in the Durable Object.",
		matches: (node) => reads(node, (name) => name === "DB"),
	},
	{
		what: "a fetch() call",
		only: ["src/channels/", "src/integrations/"],
		why: "Outgoing requests leave through a channel or a client module at the edge.",
		matches: (node) =>
			ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "fetch",
	},
	{
		what: "Date.now",
		only: ["src/agent/user-agent.ts", "src/auth/", SANDBOX],
		why: "Rules take `now` as an argument, so a test can set the clock.",
		matches: (node) => named(node, "Date", "now"),
	},
	{
		what: "an alarm write",
		only: ["src/agent/user-agent.ts", SANDBOX],
		why: "Each Durable Object computes its next alarm in one file, so one write cannot undo another.",
		matches: (node) => mentions(node, ["setAlarm", "deleteAlarm"]),
	},
	{
		what: "a timer",
		only: ["src/agent/user-agent.ts"],
		why: "A timer dies when the Durable Object is evicted. Wait with the alarm or a Pi sleep. The one timer holds the alarm handler open, and the heartbeat alarm covers its eviction.",
		matches: (node) =>
			ts.isCallExpression(node) &&
			ts.isIdentifier(node.expression) &&
			["setTimeout", "setInterval"].includes(node.expression.text),
	},
	{
		what: "a random value outside api.memo",
		only: ["src/agent/user-agent.ts", "src/auth/", SANDBOX],
		why: "A tool or task phase can rerun. Pass the value through api.memo so the rerun gets the same one.",
		matches: (node) =>
			(named(node, "crypto", "randomUUID") || named(node, "Math", "random")) &&
			ts.findAncestor(node, (ancestor) => calls(ancestor, ["memo"])) === undefined,
	},
	{
		what: "a submit() without a requestId",
		only: [],
		why: "A retried message with no requestId runs the model twice.",
		matches: (node) =>
			calls(node, ["submit"]) &&
			ts.isCallExpression(node) &&
			!node.arguments.some(
				(argument) =>
					ts.isObjectLiteralExpression(argument) &&
					argument.properties.some((property) => property.name?.getText() === "requestId"),
			),
	},
	{
		what: "JSON parsing",
		only: [
			"src/http/",
			"src/channels/",
			"src/integrations/",
			"src/agent/memory/workstreams.ts",
			"src/agent/routines/routines.ts",
			"src/agent/vault/store.ts",
		],
		why: "Outside data becomes a typed value once, at the edge or where a module reads its own rows.",
		matches: (node) => named(node, "JSON", "parse") || calls(node, ["json"]),
	},
	{
		what: "ctx.container",
		only: [SANDBOX],
		why: "Only UserSandbox drives the container. The agent reaches it through the Sandbox type over RPC.",
		matches: (node) => readsOffCtx(node, "container"),
	},
	{
		what: "the USER_SANDBOX binding",
		only: ["src/agent/user-agent.ts", "src/worker.ts"],
		why: "UserAgent reaches the owner's sandbox through one protected method, which the tests replace with a fake.",
		matches: (node) => reads(node, (name) => name === "USER_SANDBOX"),
	},
	{
		what: "the USER_AGENT binding",
		only: ["src/worker.ts", "src/http/", `${SANDBOX}egress.ts`],
		why: "The Worker routes each request to the owner's UserAgent. In the sandbox, only SandboxEgress may reach it, to hand over one outbound request.",
		matches: (node) => reads(node, (name) => name === "USER_AGENT"),
	},
	{
		what: "the R2 bucket",
		only: ["src/http/", "src/agent/runtime.ts"],
		why: "Files are stored where the upload is authorized: the Worker for owner uploads, and the agent's deps for images its tools capture.",
		matches: (node) => reads(node, (name) => name === "FILES"),
	},
	{
		what: "a secret binding",
		only: ["src/http/", "src/auth/", "src/integrations/", "src/agent/runtime.ts"],
		why: "A secret is read where a client is built. It never reaches a tool, a task or the model.",
		matches: (node) => reads(node, (name) => /(TOKEN|SECRET|KEY)$/.test(name)),
	},
	{
		what: "EXA_API_KEY",
		only: ["src/integrations/exa.ts"],
		why: "The Exa key is read where the Exa client is built, and nowhere else.",
		matches: (node) => reads(node, (name) => name === "EXA_API_KEY"),
	},
	{
		what: "KERNEL_API_KEY",
		only: ["src/integrations/kernel.ts"],
		why: "The Kernel key is read where the Kernel client is built, and nowhere else.",
		matches: (node) => reads(node, (name) => name === "KERNEL_API_KEY"),
	},
	{
		what: "the Kernel SDK",
		only: ["src/integrations/kernel.ts"],
		why: "Kernel is reached through one client, which sets retries and timeouts and never returns a live view URL to a tool.",
		matches: (node) =>
			ts.isImportDeclaration(node) &&
			ts.isStringLiteral(node.moduleSpecifier) &&
			node.moduleSpecifier.text.startsWith("@onkernel/"),
	},
	{
		what: "a Google token call",
		only: ["src/integrations/google.ts"],
		why: "Google tokens stay inside the Google client. A tool gets deps.google and never a token (D19).",
		matches: (node) => mentions(node, ["getAccessToken", "refreshToken"]),
	},
	{
		what: "an openSecret() call",
		only: [
			"src/agent/vault/",
			"src/agent/tools/dev.ts",
			"src/agent/tools/browser-vault.ts",
			"src/agent/sandbox/egress.ts",
		],
		why: "A vault value reaches only its two sinks, browser autofill and the sandbox header swap (D12).",
		matches: (node) => mentions(node, ["openSecret"]),
	},
	{
		what: "schema DDL",
		only: ["src/agent/db.ts"],
		why: "The Durable Object schema changes only through a numbered migration.",
		matches: (node) =>
			(ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) &&
			/\b(CREATE|ALTER|DROP)\s+(TABLE|INDEX)\b/i.test(node.getText()),
	},
	{
		what: "deleteAll()",
		only: [],
		why: "It erases everything the owner's Durable Object holds.",
		matches: (node) => mentions(node, ["deleteAll"]),
	},
	{
		what: "an error stack",
		only: [],
		why: "A stack trace sent to a caller or a model leaks internals.",
		matches: (node) => ts.isPropertyAccessExpression(node) && node.name.text === "stack",
	},
];

const isDynamicImport = (node: ts.Node): node is ts.CallExpression =>
	ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;

const dynamicSpecifier = (node: ts.Node) => (isDynamicImport(node) ? node.arguments[0] : undefined);

function htmlSink(node: ts.Node): string | undefined {
	if (ts.isIdentifier(node) && HTML_SINKS.has(node.text)) return node.text;
	if (named(node, "document", "write") || named(node, "document", "writeln")) return node.getText();
	return undefined;
}

const allow = JSON.parse(readFileSync(ALLOW_FILE, "utf8")) as Allow;
const under = (file: string, prefixes: string[]) => prefixes.some((prefix) => file.startsWith(prefix));

function sourceFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return entry.name.startsWith(".") ? [] : sourceFiles(path);
		return /\.tsx?$/.test(entry.name) ? [path] : [];
	});
}

function everyNode(source: ts.SourceFile, visit: (node: ts.Node) => void): void {
	const walk = (node: ts.Node) => {
		visit(node);
		for (const child of node.getChildren(source)) walk(child);
	};
	walk(source);
}

function comments(source: ts.SourceFile): Map<number, string> {
	const text = source.getFullText();
	const found = new Map<number, string>();
	const collect = (ranges: ts.CommentRange[] | undefined) => {
		for (const range of ranges ?? []) found.set(range.pos, text.slice(range.pos, range.end));
	};
	everyNode(source, (node) => {
		if (node.kind === ts.SyntaxKind.JsxText) return;
		collect(ts.getLeadingCommentRanges(text, node.getFullStart()));
		collect(ts.getTrailingCommentRanges(text, node.getEnd()));
	});
	return found;
}

function importedPath(file: string, specifier: string): string {
	if (specifier.startsWith("@web/")) return normalize(`web/src/${specifier.slice("@web/".length)}`);
	return specifier.startsWith(".") ? normalize(join(dirname(file), specifier)) : specifier;
}

function isCast(node: ts.Node): boolean {
	if (ts.isTypeAssertionExpression(node)) return true;
	return ts.isAsExpression(node) && !(ts.isTypeReferenceNode(node.type) && node.type.getText() === "const");
}

const VALIDATOR = /^parse|^(check|validate)$/;
const isUnknown = (type: ts.TypeNode | undefined) => type?.kind === ts.SyntaxKind.UnknownKeyword;

function declaredUnknown(source: ts.SourceFile, name: string): boolean {
	let found = false;
	everyNode(source, (node) => {
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name)
			found ||= isUnknown(node.type);
	});
	return found;
}

function calleeName(call: ts.CallExpression): string {
	const callee = call.expression;
	if (ts.isIdentifier(callee)) return callee.text;
	return ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
}

function untypedJsonParse(source: ts.SourceFile, node: ts.Node): boolean {
	if (!ts.isCallExpression(node) || !named(node.expression, "JSON", "parse")) return false;
	let use: ts.Node = node;
	while (
		ts.isParenthesizedExpression(use.parent) ||
		(ts.isConditionalExpression(use.parent) && use.parent.condition !== use)
	)
		use = use.parent;
	const parent = use.parent;
	if (ts.isVariableDeclaration(parent)) return !isUnknown(parent.type);
	if (
		ts.isBinaryExpression(parent) &&
		parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
		ts.isIdentifier(parent.left)
	)
		return !declaredUnknown(source, parent.left.text);
	if (ts.isReturnStatement(parent) || ts.isArrowFunction(parent))
		return !isUnknown(ts.findAncestor(parent, ts.isFunctionLike)?.type);
	if (ts.isCallExpression(parent) && parent.expression !== use) return !VALIDATOR.test(calleeName(parent));
	return true;
}

function rawTag(node: ts.Node): string | undefined {
	if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return undefined;
	return ts.isIdentifier(node.tagName) ? node.tagName.text : undefined;
}

function rendersRawElement(node: ts.Node): boolean {
	const tag = rawTag(node);
	return tag !== undefined && RAW_ELEMENTS.has(tag);
}

function check(file: string, text = readFileSync(file, "utf8")): Violation[] {
	const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
	const violations: Violation[] = [];
	const report = (pos: number, message: string) =>
		violations.push({ file, line: source.getLineAndCharacterOfPosition(pos).line + 1, message });

	const kept = new Set(allow.comments[file] ?? []);
	for (const [pos, comment] of comments(source))
		if (!kept.has(comment))
			report(
				pos,
				`comment: ${comment.split("\n")[0]} Delete it, or encode the constraint in a type or a test. A comment about something this repo cannot change goes in ${ALLOW_FILE}.`,
			);

	const layers = LAYERS.filter((layer) => file.startsWith(layer.from) && !under(file, layer.except ?? []));
	const shipped = under(file, ["src/", "shared/", "web/src/"]);
	let casts = 0;
	everyNode(source, (node) => {
		if (
			(ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) &&
			STEP_LABEL.test(node.text.replace(/^#/, ""))
		)
			report(
				node.getStart(source),
				`name "${node.text}" carries a plan step id. Name it after what it holds.`,
			);
		const declaration = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node : undefined;
		const typeOnly =
			declaration !== undefined &&
			(ts.isImportDeclaration(declaration)
				? declaration.importClause?.isTypeOnly
				: declaration.isTypeOnly) === true;
		const specifier = declaration?.moduleSpecifier ?? dynamicSpecifier(node);
		if (
			file.startsWith("src/channels/") &&
			ts.isImportSpecifier(node) &&
			SECRET_TYPES.has((node.propertyName ?? node.name).text)
		)
			report(
				node.getStart(source),
				`${(node.propertyName ?? node.name).text} holds a vault value, and a channel must never carry one.`,
			);
		if (
			file.startsWith(SANDBOX) &&
			(ts.isIdentifier(node) || ts.isStringLiteralLike(node)) &&
			SECRET_NAME.test(node.text)
		)
			report(
				node.getStart(source),
				`${node.text} names a secret binding. The sandbox never reaches a secret, so no secret goes into the image, start() or a command (D45).`,
			);
		if (specifier !== undefined && ts.isStringLiteral(specifier)) {
			const target = importedPath(file, specifier.text);
			for (const layer of layers)
				if ((!typeOnly || layer.types) && under(target, layer.mayNotImport))
					report(node.getStart(source), `${layer.from} may not import ${target}. ${layer.why}`);
			if (file.startsWith("src/") && ts.isExportDeclaration(node) && target === CONTRACTS)
				report(
					node.getStart(source),
					`src/ may not re-export ${CONTRACTS}. Import the type from ${CONTRACTS} where it is used.`,
				);
		}
		if (file.startsWith("src/"))
			for (const site of SITES)
				if (site.matches(node) && !under(file, site.only))
					report(
						node.getStart(source),
						site.only.length === 0
							? `${site.what} is not allowed in src/. ${site.why}`
							: `${site.what} belongs in ${site.only.join(", ")}. ${site.why}`,
					);
		if (under(file, ["src/", "shared/"]) && isDynamicImport(node))
			report(
				node.getStart(source),
				"a dynamic import() is not allowed. Import at the top of the file, so the layer rules see every dependency.",
			);
		if (file.startsWith("src/") && untypedJsonParse(source, node))
			report(
				node.getStart(source),
				"JSON.parse returns any. Assign it to a variable typed unknown, return it from a function typed unknown, or pass it straight to a validator or parse* function.",
			);
		if (file.startsWith("web/src/") && ts.isIdentifier(node) && EFFECT_HOOKS.has(node.text))
			report(
				node.getStart(source),
				`${node.text} is banned (D32). Read a store with useSyncExternalStore, derive in render, attach DOM listeners in a ref callback, and act in an event handler.`,
			);
		const sink = file.startsWith("web/src/") ? htmlSink(node) : undefined;
		if (sink !== undefined)
			report(
				node.getStart(source),
				`${sink} is banned. No HTML from the model reaches the page: render Markdown with Streamdown in web/src/chat/markdown.tsx.`,
			);
		if (file.startsWith("web/src/") && !file.startsWith(SHADCN_UI) && rendersRawElement(node))
			report(
				node.getStart(source),
				`a raw <${rawTag(node)}> is banned outside ${SHADCN_UI}. Render the shadcn component from @web/components/ui.`,
			);
		if (shipped && isCast(node)) casts += 1;
	});

	const allowedCasts = allow.casts[file] ?? 0;
	if (shipped && casts > allowedCasts)
		report(
			0,
			`${casts} type casts, ${allowedCasts} allowed. Parse the value at the boundary and return the type.`,
		);
	if (shipped && casts < allowedCasts)
		report(0, `${casts} type casts, ${allowedCasts} allowed. Lower the number in ${ALLOW_FILE} to ${casts}.`);

	const baseName = (file.split("/").pop() ?? "").replace(/\..*$/, "");
	if (STEP_LABEL.test(baseName)) report(0, "file name carries a plan step id. Name it after what it holds.");
	return violations;
}

function inexactVersions(): Violation[] {
	const manifest = JSON.parse(readFileSync("package.json", "utf8")) as Record<string, Record<string, string>>;
	return ["dependencies", "devDependencies"].flatMap((group) =>
		Object.entries(manifest[group] ?? {})
			.filter(([, version]) => !EXACT_VERSION.test(version))
			.map(([name, version]) => ({
				file: "package.json",
				line: 1,
				message: `${name} is "${version}". Pin the exact version.`,
			})),
	);
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

function durableObjectMigrations(): Record<string, string> {
	const source = ts.createSourceFile(
		DURABLE_OBJECT_SCHEMA,
		readFileSync(DURABLE_OBJECT_SCHEMA, "utf8"),
		ts.ScriptTarget.Latest,
		true,
	);
	const constants = new Map<string, ts.Expression>();
	for (const statement of source.statements)
		if (ts.isVariableStatement(statement))
			for (const declaration of statement.declarationList.declarations)
				if (ts.isIdentifier(declaration.name) && declaration.initializer !== undefined)
					constants.set(declaration.name.text, declaration.initializer);
	const list = constants.get("MIGRATIONS");
	if (list === undefined || !ts.isArrayLiteralExpression(list)) return {};
	return Object.fromEntries(
		list.elements.map((element, index) => [
			`${DURABLE_OBJECT_SCHEMA}#${index + 1}`,
			hash((constants.get(element.getText()) ?? element).getText()),
		]),
	);
}

function changedMigrations(): Violation[] {
	const shipped = {
		...durableObjectMigrations(),
		...Object.fromEntries(
			readdirSync(D1_MIGRATIONS).map((name) => [
				`${D1_MIGRATIONS}/${name}`,
				hash(readFileSync(join(D1_MIGRATIONS, name), "utf8")),
			]),
		),
	};
	const names = new Set([...Object.keys(shipped), ...Object.keys(allow.migrations)]);
	return [...names].flatMap((name) => {
		const [recorded, current] = [allow.migrations[name], shipped[name]];
		if (recorded === current) return [];
		const message =
			recorded === undefined
				? `${name} is new. Record "${current}" for it in ${ALLOW_FILE} in the commit that adds it.`
				: `${name} changed or was removed after it shipped. A deployed database has already run it. Add a new migration.`;
		return [{ file: name.split("#")[0] ?? name, line: 1, message }];
	});
}

function typesOnly(clause: ts.ImportClause | undefined): boolean {
	if (clause === undefined) return false;
	if (clause.isTypeOnly) return true;
	const bindings = clause.namedBindings;
	return (
		clause.name === undefined &&
		bindings !== undefined &&
		ts.isNamedImports(bindings) &&
		bindings.elements.every((element) => element.isTypeOnly)
	);
}

function webImports(file: string): string[] {
	const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
	const specifiers: ts.Node[] = [];
	everyNode(source, (node) => {
		if (ts.isImportDeclaration(node) && !typesOnly(node.importClause)) specifiers.push(node.moduleSpecifier);
		if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier !== undefined)
			specifiers.push(node.moduleSpecifier);
		const dynamic = dynamicSpecifier(node);
		if (dynamic !== undefined) specifiers.push(dynamic);
	});
	return specifiers.flatMap((specifier) => {
		if (!ts.isStringLiteral(specifier)) return [];
		const target = importedPath(file, specifier.text);
		return [`${target}.tsx`, `${target}.ts`, `${target}/index.tsx`, `${target}/index.ts`, target];
	});
}

function unusedShadcnFiles(files: string[]): Violation[] {
	const web = files.filter((file) => file.startsWith("web/src/"));
	const reached = new Set([WEB_ENTRY]);
	const queue = [...reached];
	for (let file = queue.pop(); file !== undefined; file = queue.pop())
		for (const target of webImports(file))
			if (web.includes(target) && !reached.has(target)) {
				reached.add(target);
				queue.push(target);
			}
	return web
		.filter((file) => file.startsWith(SHADCN_UI) && !reached.has(file))
		.map((file) => ({
			file,
			line: 1,
			message: `nothing reachable from ${WEB_ENTRY} imports it. Delete it.`,
		}));
}

const MUST_CATCH: { file: string; text: string; message: RegExp }[] = [
	{
		file: "src/agent/tools/t.ts",
		text: "const { openSecret } = deps.vault;\nopenSecret(name, sink);",
		message: /openSecret/,
	},
	{ file: "src/agent/tools/t.ts", text: 'deps.vault["openSecret"](name, sink);', message: /openSecret/ },
	{ file: "src/agent/sandbox/hosts.ts", text: "deps.vault.openSecret(name, sink);", message: /openSecret/ },
	{ file: "src/agent/t.ts", text: "deleteAll.call(storage);", message: /deleteAll/ },
	{ file: "src/agent/t.ts", text: 'storage["deleteAll"]();', message: /deleteAll/ },
	{
		file: "src/agent/tools/t.ts",
		text: "const { getAccessToken } = google;\ngetAccessToken();",
		message: /Google token/,
	},
	{ file: "src/agent/t.ts", text: 'import { setAlarm } from "./x";\nsetAlarm(1);', message: /alarm write/ },
	{ file: "src/agent/tools/t.ts", text: "storage.setAlarm(Date.now());", message: /alarm write/ },
	{ file: "src/agent/tools/t.ts", text: "const { TELEGRAM_BOT_TOKEN } = env;", message: /secret binding/ },
	{ file: "src/agent/tools/t.ts", text: 'env["VAULT_MASTER_KEY"];', message: /secret binding/ },
	{ file: "src/agent/t.ts", text: "const { DB } = env;", message: /D1 binding/ },
	{ file: "src/agent/t.ts", text: "this.ctx.container.start();", message: /ctx\.container/ },
	{ file: "src/agent/t.ts", text: "const { container } = this.ctx;", message: /ctx\.container/ },
	{
		file: "src/agent/tools/t.ts",
		text: "env.USER_SANDBOX.getByName(id);",
		message: /USER_SANDBOX/,
	},
	{ file: "src/sandbox/t.ts", text: 'const name = "VAULT_MASTER_KEY";', message: /secret binding/ },
	{
		file: "src/sandbox/user-sandbox.ts",
		text: "this.env.USER_AGENT.getByName(id);",
		message: /USER_AGENT/,
	},
	{ file: "src/t.ts", text: 'import "@web/lib/me";', message: /may not import web\/src\/lib\/me/ },
	{ file: "src/t.ts", text: 'const sql = "create table x (a text)";', message: /schema DDL/ },
	{ file: "shared/t.ts", text: 'const load = () => import("./x");', message: /dynamic import/ },
	{
		file: "web/src/t.tsx",
		text: 'const load = () => import("../../src/worker");',
		message: /may not import src\/worker/,
	},
	{ file: "web/src/t.tsx", text: 'document.write("x");', message: /document\.write is banned/ },
	{
		file: "web/src/t.tsx",
		text: 'el.insertAdjacentHTML("beforeend", x);',
		message: /insertAdjacentHTML is banned/,
	},
	{ file: "web/src/t.tsx", text: "const html = el.outerHTML;", message: /outerHTML is banned/ },
	{ file: "web/src/t.tsx", text: 'const f = <iframe title="t" srcDoc="x" />;', message: /srcDoc is banned/ },
];

const uncaught = MUST_CATCH.filter(
	({ file, text, message }) => !check(file, text).some((violation) => message.test(violation.message)),
).map(({ file, text }) => ({
	file: "scripts/guard.ts",
	line: 1,
	message: `the guard no longer catches ${JSON.stringify(text)} in ${file}.`,
}));

const files = ROOTS.flatMap(sourceFiles);
const violations = [
	...uncaught,
	...files.flatMap((file) => check(file)),
	...unusedShadcnFiles(files),
	...inexactVersions(),
	...changedMigrations(),
];
for (const file of [...Object.keys(allow.comments), ...Object.keys(allow.casts)])
	if (!files.includes(file))
		violations.push({ file: ALLOW_FILE, line: 1, message: `lists ${file}, which no longer exists.` });

for (const { file, line, message } of violations) console.error(`${file}:${line} ${message}`);
if (violations.length > 0) {
	console.error(`guard: ${violations.length} violation(s)`);
	process.exit(1);
}
console.log(`guard: ${files.length} files clean`);
