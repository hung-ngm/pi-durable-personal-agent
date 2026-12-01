import type { Activity, AuditEntry, AuditPage } from "@pi-agent/contracts";
import type { Db } from "#agent/core/db";
import { type AuditCursor, type AuditRow, auditCursor, auditPage } from "#agent/core/effects";
import { listTaskSummaries } from "#agent/domains/browser";
import { listRoutines } from "#agent/domains/routines";
import {
	hidePreviewTokens,
	listHosts,
	listSessions,
	openPorts,
	reconcileSessions,
} from "#agent/domains/sandbox";
import type { Session } from "#container/protocol";

const AUDIT_PAGE = 50;
const BROWSER_TASKS = 20;
const SESSIONS = 20;

export type ActivityDeps = {
	db: Db;
	mask: (text: string) => string;
	previewDomain: string | null;
};

function shown(deps: ActivityDeps, text: string): string;
function shown(deps: ActivityDeps, text: null): null;
function shown(deps: ActivityDeps, text: string | null): string | null;
function shown(deps: ActivityDeps, text: string | null): string | null {
	if (text === null) return null;
	return hidePreviewTokens(deps.mask(text), deps.previewDomain);
}

function toEntry(deps: ActivityDeps, row: AuditRow): AuditEntry {
	return {
		key: row.key,
		action: row.action,
		detail: shown(deps, row.detail),
		status: row.status,
		outcome: shown(deps, row.outcome),
		startedAt: row.startedAt,
		endedAt: row.endedAt,
	};
}

export async function readAuditPage(deps: ActivityDeps, before: AuditCursor | undefined): Promise<AuditPage> {
	const page = await auditPage(deps.db, before, AUDIT_PAGE);
	const last = page.rows.at(-1);
	return {
		rows: page.rows.map((row) => toEntry(deps, row)),
		next: page.more && last !== undefined ? auditCursor({ startedAt: last.startedAt, key: last.key }) : null,
	};
}

export async function readActivity(
	deps: ActivityDeps,
	live: Session | null | "unknown",
	now: number,
): Promise<Activity> {
	if (live !== "unknown") await reconcileSessions(deps.db, live, now);
	const [audit, routines, tasks, sessions, hosts, ports] = await Promise.all([
		readAuditPage(deps, undefined),
		listRoutines(deps.db),
		listTaskSummaries(deps.db, BROWSER_TASKS),
		listSessions(deps.db, SESSIONS),
		listHosts(deps.db),
		openPorts(deps.db, now),
	]);
	return {
		audit,
		routines,
		browserTasks: tasks.map((task) => ({ ...task, message: shown(deps, task.message) })),
		sandbox: { sessions, hosts, ports },
	};
}
