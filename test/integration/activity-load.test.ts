import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { openDb } from "../../src/agent/core/db";
import { type AuditCursor, auditPage } from "../../src/agent/core/effects";
import type { UserAgent } from "../worker";

const COUNT = 10_000;
const PAGE = 50;
const COLUMNS = [
	"key",
	"action",
	"substr(detail, 1, 2000) AS detail",
	"approval_id AS approvalId",
	"status",
	"outcome",
	"started_at AS startedAt",
	"ended_at AS endedAt",
].join(", ");
const FIRST_PAGE = `SELECT ${COLUMNS} FROM audit ORDER BY started_at DESC, key DESC LIMIT ?`;
const NEXT_PAGE = `SELECT ${COLUMNS} FROM audit WHERE (started_at, key) < (?, ?) ORDER BY started_at DESC, key DESC LIMIT ?`;

it("pages 10000 audit rows newest first", async () => {
	await runInDurableObject(env.USER_AGENT.getByName("activity-load"), async (_instance, state) => {
		state.storage.transactionSync(() => {
			for (let i = 0; i < COUNT; i++) {
				state.storage.sql.exec(
					"INSERT INTO audit (key, action, detail, status, started_at) VALUES (?, 'act', ?, 'succeeded', ?)",
					String(i).padStart(5, "0"),
					i === 0 ? "x".repeat(2500) : "d",
					Math.floor(i / 3),
				);
			}
		});

		const db = await openDb(state.storage);
		const keys: string[] = [];
		const pages: { length: number; more: boolean }[] = [];
		let detailAtZero: string | undefined;
		let before: AuditCursor | undefined;
		do {
			const page = await auditPage(db, before, PAGE);
			pages.push({ length: page.rows.length, more: page.more });
			for (const row of page.rows) {
				keys.push(row.key);
				if (row.key === "00000") detailAtZero = row.detail;
			}
			const last = page.rows.at(-1);
			if (last === undefined) break;
			before = { startedAt: last.startedAt, key: last.key };
		} while (pages.at(-1)?.more === true);

		const expected = Array.from({ length: COUNT }, (_, index) => String(index).padStart(5, "0")).sort(
			(a, b) => {
				const byTime = Math.floor(Number(b) / 3) - Math.floor(Number(a) / 3);
				if (byTime !== 0) return byTime;
				if (a === b) return 0;
				return a > b ? -1 : 1;
			},
		);
		expect(new Set(keys).size).toBe(COUNT);
		expect(keys).toEqual(expected);
		expect(detailAtZero?.length).toBe(2000);
		expect(pages.every((page) => page.length === PAGE)).toBe(true);
		expect(pages.slice(0, -1).every((page) => page.more)).toBe(true);
		expect(pages.at(-1)?.more).toBe(false);

		const planOf = (sql: string, ...bindings: (number | string)[]) =>
			state.storage.sql
				.exec<Record<string, string | number | null>>(`EXPLAIN QUERY PLAN ${sql}`, ...bindings)
				.toArray()
				.map((row) => Object.values(row).join(" "))
				.join("\n");
		const plans = [planOf(FIRST_PAGE, PAGE), planOf(NEXT_PAGE, 0, "00000", PAGE)];
		for (const plan of plans) {
			expect(plan).toContain("audit_page");
			expect(plan).not.toContain("USE TEMP B-TREE");
		}
	});
}, 60_000);

function report(name: string, samples: number[]): void {
	const sorted = [...samples].sort((left, right) => left - right);
	const low = sorted[0] ?? 0;
	const high = sorted.at(-1) ?? low;
	const median = sorted[Math.floor(sorted.length / 2)] ?? low;
	console.log(
		`${name} ${samples.map((sample) => sample.toFixed(1)).join(" ")} median ${median.toFixed(1)} spread ${(high - low).toFixed(1)}`,
	);
}

async function timeActivity(
	name: string,
	count: number,
): Promise<{ ms: number; rows: number; next: string | null }[]> {
	return runInDurableObject(env.USER_AGENT.getByName(name), async (instance: UserAgent, state) => {
		state.storage.transactionSync(() => {
			for (let i = 0; i < count; i++) {
				state.storage.sql.exec(
					"INSERT INTO audit (key, action, detail, status, started_at) VALUES (?, 'act', 'd', 'succeeded', ?)",
					String(i).padStart(6, "0"),
					i,
				);
			}
		});
		const samples: { ms: number; rows: number; next: string | null }[] = [];
		while (samples.length < 5) {
			const started = performance.now();
			const page = await instance.activity();
			samples.push({
				ms: performance.now() - started,
				rows: page.audit.rows.length,
				next: page.audit.next,
			});
		}
		return samples;
	});
}

it("prints activity() wall time at 10000 and 100000 audit rows", async () => {
	const ten = await timeActivity("activity-time-10k", 10_000);
	const hundred = await timeActivity("activity-time-100k", 100_000);
	for (const sample of [...ten, ...hundred]) {
		expect(sample.rows).toBe(50);
		expect(sample.next).not.toBeNull();
	}
	report(
		"activity-time-10k ms",
		ten.map((sample) => sample.ms),
	);
	report(
		"activity-time-100k ms",
		hundred.map((sample) => sample.ms),
	);
}, 180_000);
