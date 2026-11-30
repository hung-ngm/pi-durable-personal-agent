import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "../..");
const BIOME = join(ROOT, "node_modules/.bin/biome");

const MUST_CATCH: { file: string; text: string; message: RegExp }[] = [
	{
		file: "src/agent/core/a.ts",
		text: 'import type { Vault } from "../domains/vault";',
		message: /core\/ may not import a domain/,
	},
	{
		file: "src/agent/core/b.ts",
		text: 'import { run } from "#agent/runtime";',
		message: /core\/ may not import/,
	},
	{
		file: "src/agent/domains/sandbox/a.ts",
		text: 'import { NAME_PATTERN } from "../vault/parse";',
		message: /private to its domain/,
	},
	{
		file: "src/agent/runtime.ts",
		text: 'import { findImages } from "./domains/browser/images";',
		message: /private to its domain/,
	},
	{
		file: "src/agent/owner/a.ts",
		text: 'import { seal } from "../domains/vault/crypto";',
		message: /private to its domain/,
	},
	{
		file: "src/agent/domains/web/a.ts",
		text: 'import { exaClient } from "#integrations/exa";',
		message: /domains\/ may not import/,
	},
	{
		file: "src/agent/domains/web/b.ts",
		text: 'import { start } from "#agent/core/reply";',
		message: /domains\/ may not import/,
	},
	{
		file: "src/agent/domains/web/c.ts",
		text: 'import { env } from "cloudflare:workers";',
		message: /domains\/ may not import/,
	},
	{
		file: "src/agent/domains/web/d.ts",
		text: 'import { a } from "../../../integrations/exa";',
		message: /climbs at most one folder/,
	},
	{
		file: "src/http/a.ts",
		text: 'import { a } from "../agent/runtime";',
		message: /leaves its top-level folder/,
	},
	{
		file: "src/worker.ts",
		text: 'import { a } from "../test/worker";',
		message: /leaves its top-level folder/,
	},
	{
		file: "src/agent/a.ts",
		text: 'import { routes } from "#http/router";',
		message: /agent\/ may not import src\/http/,
	},
	{
		file: "src/agent/b.ts",
		text: 'import { UserAgent } from "./user-agent";',
		message: /agent\/ may not import/,
	},
	{
		file: "src/integrations/a.ts",
		text: 'import { a } from "#agent/core/tools";',
		message: /integrations\/ may not import/,
	},
	{
		file: "src/channels/a.ts",
		text: 'import { a } from "#agent/core/inbound";',
		message: /channels\/ may not import/,
	},
	{
		file: "src/auth/a.ts",
		text: 'import { a } from "#channels/web-socket";',
		message: /auth\/ may not import/,
	},
	{
		file: "src/container/a.ts",
		text: 'import { a } from "#agent/core/db";',
		message: /container\/ may not import/,
	},
	{
		file: "src/http/b.ts",
		text: 'import type { Sandbox } from "#container/user-sandbox";',
		message: /Only the Worker entry exports the UserSandbox/,
	},
	{ file: "src/c.ts", text: 'import "@web/lib/me";', message: /src\/ may not import web\// },
	{ file: "src/agent/c.ts", text: 'const load = () => import("./x");', message: /dynamic import/ },
	{
		file: "packages/contracts/src/a.ts",
		text: 'const load = () => import("./x");',
		message: /dynamic import/,
	},
	{
		file: "packages/contracts/src/b.ts",
		text: 'import { a } from "../../../src/agent/core/db";',
		message: /may not leave packages\/contracts/,
	},
	{
		file: "web/src/a.tsx",
		text: 'const load = () => import("../../src/worker");',
		message: /climbs at most one folder/,
	},
	{
		file: "web/src/chat/a.tsx",
		text: 'import type { Db } from "#agent/core/db";',
		message: /web\/src\/ may not import src\//,
	},
	{ file: "web/src/b.tsx", text: 'document.write("x");', message: /HTML sink is banned/ },
	{ file: "web/src/c.tsx", text: 'el.insertAdjacentHTML("beforeend", x);', message: /HTML sink is banned/ },
	{ file: "web/src/d.tsx", text: "const html = el.outerHTML;", message: /HTML sink is banned/ },
	{
		file: "web/src/e.tsx",
		text: 'const f = <iframe title="t" srcDoc="x" />;',
		message: /HTML sink is banned/,
	},
	{
		file: "src/agent/domains/web/e.ts",
		text: "const { openSecret } = deps.vault;\nopenSecret(name, sink);",
		message: /openSecret/,
	},
	{
		file: "src/agent/domains/web/f.ts",
		text: 'deps.vault["openSecret"](name, sink);',
		message: /openSecret/,
	},
	{
		file: "src/agent/domains/sandbox/hosts.ts",
		text: "deps.vault.openSecret(name, sink);",
		message: /openSecret/,
	},
	{ file: "src/agent/d.ts", text: "deleteAll.call(storage);", message: /deleteAll/ },
	{ file: "src/agent/e.ts", text: 'storage["deleteAll"]();', message: /deleteAll/ },
	{
		file: "src/agent/domains/web/g.ts",
		text: "const { getAccessToken } = google;\ngetAccessToken();",
		message: /Google token/,
	},
	{ file: "src/agent/f.ts", text: 'import { setAlarm } from "./x";\nsetAlarm(1);', message: /alarm write/ },
	{ file: "src/agent/domains/web/h.ts", text: "storage.setAlarm(now);", message: /alarm write/ },
	{
		file: "src/agent/domains/web/i.ts",
		text: "const { TELEGRAM_BOT_TOKEN } = env;",
		message: /secret binding/,
	},
	{ file: "src/agent/domains/web/j.ts", text: 'env["VAULT_MASTER_KEY"];', message: /secret binding/ },
	{ file: "src/agent/domains/web/k.ts", text: "env.EXA_API_KEY;", message: /EXA_API_KEY belongs/ },
	{ file: "src/integrations/b.ts", text: "env.KERNEL_API_KEY;", message: /KERNEL_API_KEY belongs/ },
	{ file: "src/agent/g.ts", text: "const { DB } = env;", message: /D1 binding/ },
	{ file: "src/agent/h.ts", text: "this.ctx.container.start();", message: /ctx\.container/ },
	{ file: "src/agent/i.ts", text: "const { container } = this.ctx;", message: /ctx\.container/ },
	{ file: "src/agent/domains/web/l.ts", text: "env.USER_SANDBOX.getByName(id);", message: /USER_SANDBOX/ },
	{
		file: "src/container/user-sandbox.ts",
		text: "this.env.USER_AGENT.getByName(id);",
		message: /USER_AGENT/,
	},
	{ file: "src/agent/j.ts", text: "env.FILES.put(key, body);", message: /R2 bucket/ },
	{ file: "src/container/b.ts", text: 'const name = "VAULT_MASTER_KEY";', message: /names a secret binding/ },
	{
		file: "src/channels/b.ts",
		text: 'import type { VaultPayload } from "@pi-agent/contracts";',
		message: /hold a vault value/,
	},
	{ file: "src/d.ts", text: 'const sql = "create table x (a text)";', message: /Schema DDL/ },
	{ file: "src/agent/k.ts", text: "h.signal(name, payload);", message: /signal\(\) call/ },
	{ file: "src/agent/l.ts", text: "await fetch(url);", message: /fetch\(\) call/ },
	{ file: "src/agent/m.ts", text: "const at = Date.now();", message: /Date\.now/ },
	{ file: "src/agent/n.ts", text: "setTimeout(done, 10);", message: /timer belongs/ },
	{ file: "src/agent/domains/web/m.ts", text: "const id = crypto.randomUUID();", message: /random value/ },
	{ file: "src/agent/o.ts", text: "harness.submit({ text });", message: /submit\(\) without a requestId/ },
	{ file: "src/agent/domains/web/n.ts", text: "const v = JSON.parse(raw);", message: /JSON parsing/ },
	{ file: "src/agent/domains/web/o.ts", text: 'import Kernel from "@onkernel/sdk";', message: /Kernel SDK/ },
	{ file: "src/agent/p.ts", text: "const trace = error.stack;", message: /error stack/ },
];

const MAY_PASS: { file: string; text: string }[] = [
	{ file: "src/agent/domains/web/p.ts", text: 'import type { Web } from "#integrations/exa";' },
	{ file: "src/channels/c.ts", text: 'import type { Inbound } from "#agent/core/inbound";' },
	{ file: "src/agent/domains/browser/operator/a.ts", text: 'import { tasks } from "../tasks";' },
	{ file: "src/agent/domains/web/q.ts", text: 'import { vault } from "../vault";' },
	{ file: "src/agent/domains/web/r.ts", text: 'const id = api.memo("id", () => crypto.randomUUID());' },
	{ file: "src/agent/q.ts", text: "harness.submit({ text, requestId });" },
	{ file: "packages/contracts/src/c.ts", text: 'import type { Routine } from "./routines";' },
	{ file: "web/src/chat/b.tsx", text: 'import { a } from "../lib/me";\nconst load = () => import("./x");' },
];

let dir: string;
let found: Map<string, string[]>;

function lint(): Map<string, string[]> {
	const run = spawnSync(BIOME, ["lint", ".", "--reporter=json", "--max-diagnostics=none"], {
		cwd: dir,
		encoding: "utf8",
	});
	const report: { diagnostics: { message: string; location: { path: string } }[] } = JSON.parse(run.stdout);
	const byFile = new Map<string, string[]>();
	for (const { message, location } of report.diagnostics)
		byFile.set(location.path, [...(byFile.get(location.path) ?? []), message]);
	return byFile;
}

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "biome-rules-"));
	const config: { files: unknown; overrides: { plugins?: string[] }[] } = JSON.parse(
		readFileSync(join(ROOT, "biome.json"), "utf8"),
	);
	const plugins = config.overrides.filter((override) => override.plugins !== undefined);
	writeFileSync(
		join(dir, "biome.json"),
		JSON.stringify({ files: config.files, linter: { rules: { preset: "none" } }, overrides: plugins }),
	);
	cpSync(join(ROOT, "scripts/biome"), join(dir, "scripts/biome"), {
		recursive: true,
		filter: (path) => !path.endsWith(".ts"),
	});
	for (const { file, text } of [...MUST_CATCH, ...MAY_PASS]) {
		mkdirSync(join(dir, dirname(file)), { recursive: true });
		writeFileSync(join(dir, file), `${text}\n`);
	}
	found = lint();
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("the Biome plugins in scripts/biome", () => {
	it.each(MUST_CATCH)("catch $text in $file", ({ file, message }) => {
		expect(found.get(file) ?? []).toContainEqual(expect.stringMatching(message));
	});

	it.each(MAY_PASS)("pass $text in $file", ({ file }) => {
		expect(found.get(file) ?? []).toEqual([]);
	});
});
