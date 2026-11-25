import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

type Unit = { file: string; symbol: string | null; model: string[]; sha256: string };
type Covered = { syncCommit: string; units: Unit[] };

const skillDir = import.meta.dirname;
const repoRoot = path.resolve(skillDir, "../../..");
const coveredPath = path.join(skillDir, "covered.json");
const skillPath = path.relative(repoRoot, path.join(skillDir, "SKILL.md"));

function declaredName(node: ts.Node): string | undefined {
	if (
		ts.isFunctionDeclaration(node) ||
		ts.isMethodDeclaration(node) ||
		ts.isPropertyDeclaration(node) ||
		ts.isPropertyAssignment(node) ||
		ts.isVariableDeclaration(node) ||
		ts.isGetAccessorDeclaration(node)
	)
		return node.name?.getText();
	return undefined;
}

function unitText(unit: Unit): string | undefined {
	const text = readFileSync(path.join(repoRoot, unit.file), "utf8");
	if (unit.symbol === null) return text;
	const source = ts.createSourceFile(unit.file, text, ts.ScriptTarget.Latest, true);
	const matches: string[] = [];
	const visit = (node: ts.Node): void => {
		if (declaredName(node) === unit.symbol) matches.push(node.getText(source));
		ts.forEachChild(node, visit);
	};
	visit(source);
	return matches.length === 1 ? matches[0] : undefined;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const label = (unit: Unit) => (unit.symbol === null ? unit.file : `${unit.file} ${unit.symbol}`);

const covered = JSON.parse(readFileSync(coveredPath, "utf8")) as Covered;
const current = covered.units.map((unit) => ({ unit, text: unitText(unit) }));

const missing = current.filter(({ text }) => text === undefined);
for (const { unit } of missing)
	console.error(`${label(unit)}: expected exactly one declaration with that name, so the coverage record is out of date.`);

if (process.argv.includes("--update")) {
	if (missing.length > 0) {
		console.error(`Fix the unit list in ${path.relative(repoRoot, coveredPath)}, then run --update again.`);
		process.exit(1);
	}
	const syncCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
	const units = current.map(({ unit, text }) => ({ ...unit, sha256: sha256(text ?? "") }));
	writeFileSync(coveredPath, `${JSON.stringify({ syncCommit, units }, null, "\t")}\n`);
	console.log(`Recorded ${units.length} covered units on top of ${syncCommit.slice(0, 7)}.`);
	process.exit(0);
}

const changed = current.filter(({ unit, text }) => text !== undefined && sha256(text) !== unit.sha256);
for (const { unit } of changed)
	console.error(
		`${label(unit)} changed since ${covered.syncCommit.slice(0, 7)}. The model actions that describe it: ${unit.model.join(", ")}.`,
	);

if (missing.length + changed.length > 0) {
	console.error(`The routine lifecycle model may no longer describe this code. Follow ${skillPath}.`);
	process.exit(1);
}
console.log(`Routine lifecycle model is in step with the code (${current.length} covered units).`);
