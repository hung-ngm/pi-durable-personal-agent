import { DurableObjectSqliteDatabase } from "@earendil-works/chord/sqlite/cloudflare";

export type Db = DurableObjectSqliteDatabase;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS profile (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	text TEXT NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS workstreams (
	id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	notes TEXT NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_proposals (
	id TEXT PRIMARY KEY,
	change TEXT NOT NULL,
	reason TEXT NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'rejected')),
	created_at INTEGER NOT NULL,
	decided_at INTEGER
);
CREATE TABLE IF NOT EXISTS routines (
	id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	instruction TEXT NOT NULL,
	timing TEXT NOT NULL,
	missed TEXT NOT NULL CHECK (missed IN ('skip', 'run_once')),
	status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'done')),
	next_run_at INTEGER,
	failures INTEGER NOT NULL DEFAULT 0,
	conversation_id INTEGER UNIQUE,
	created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS routines_due ON routines (status, next_run_at);
CREATE TABLE IF NOT EXISTS routine_runs (
	routine_id TEXT NOT NULL REFERENCES routines (id) ON DELETE CASCADE,
	scheduled_at INTEGER NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('claimed', 'running', 'succeeded', 'failed')),
	ended_at INTEGER,
	PRIMARY KEY (routine_id, scheduled_at)
);
CREATE INDEX IF NOT EXISTS routine_runs_claimed ON routine_runs (status);
CREATE TABLE IF NOT EXISTS questions (
	id TEXT PRIMARY KEY,
	task_id INTEGER NOT NULL,
	text TEXT NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('open', 'answered', 'closed')),
	asked_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	answered_by TEXT UNIQUE
);
`;

/** App tables share Pi's queue, so an app write never lands inside one of Pi's open transactions. */
export async function openDb(
	storage: ConstructorParameters<typeof DurableObjectSqliteDatabase>[0],
): Promise<Db> {
	const db = new DurableObjectSqliteDatabase(storage);
	await db.exec(SCHEMA);
	return db;
}
