import { DurableObjectSqliteDatabase } from "@earendil-works/chord/sqlite/cloudflare";

export type Db = DurableObjectSqliteDatabase;

const INITIAL_TABLES = `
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

const MEMORY_SLOTS = `
CREATE TABLE personal_info (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	firstName TEXT,
	lastName TEXT,
	email TEXT,
	phone TEXT,
	dateOfBirth TEXT,
	addressLine1 TEXT,
	addressLine2 TEXT,
	city TEXT,
	region TEXT,
	postalCode TEXT,
	countryCode TEXT
);
CREATE TABLE profile_facts (
	id TEXT PRIMARY KEY,
	text TEXT NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE INDEX profile_facts_updated ON profile_facts (updated_at);
INSERT INTO profile_facts (id, text, updated_at)
	SELECT lower(hex(randomblob(4))), text, updated_at FROM profile WHERE trim(text) <> '';
DROP TABLE profile;
CREATE TABLE workstreams_v2 (
	id TEXT PRIMARY KEY,
	revision INTEGER NOT NULL,
	content TEXT,
	last_operation_id TEXT,
	updated_at INTEGER NOT NULL
);
INSERT INTO workstreams_v2 (id, revision, content, last_operation_id, updated_at)
	SELECT id, 1,
		json_object('title', title, 'objective', title, 'status', 'active', 'notes', notes, 'nextStep', '', 'sources', json('[]')),
		NULL, updated_at
	FROM workstreams;
DROP TABLE workstreams;
ALTER TABLE workstreams_v2 RENAME TO workstreams;
CREATE INDEX workstreams_updated ON workstreams (updated_at);
DROP TABLE memory_proposals;
`;

const APPROVALS_AND_AUDIT = `
CREATE TABLE approvals (
	id TEXT PRIMARY KEY,
	task_id INTEGER NOT NULL,
	hash TEXT NOT NULL,
	tool TEXT NOT NULL,
	arguments TEXT NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'cancelled')),
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	decided_at INTEGER,
	notified INTEGER NOT NULL DEFAULT 0,
	telegram_chat TEXT,
	telegram_message INTEGER,
	UNIQUE (task_id, hash)
);
CREATE INDEX approvals_status ON approvals (status, created_at);
CREATE TABLE audit (
	key TEXT PRIMARY KEY,
	action TEXT NOT NULL,
	detail TEXT NOT NULL,
	approval_id TEXT,
	status TEXT NOT NULL CHECK (status IN ('started', 'succeeded', 'failed', 'blocked', 'outcome_unknown')),
	outcome TEXT,
	started_at INTEGER NOT NULL,
	ended_at INTEGER
);
CREATE INDEX audit_started ON audit (started_at);
`;

const VAULT = `
CREATE TABLE vault_items (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL UNIQUE,
	kind TEXT NOT NULL CHECK (kind IN ('login', 'card', 'note')),
	label TEXT NOT NULL,
	hint TEXT NOT NULL,
	origins TEXT NOT NULL,
	ciphertext TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE TABLE vault_setups (
	id TEXT PRIMARY KEY,
	conversation_id INTEGER NOT NULL,
	channel TEXT NOT NULL CHECK (channel IN ('web', 'telegram')),
	kind TEXT NOT NULL CHECK (kind IN ('login', 'card', 'note')),
	name TEXT NOT NULL,
	label TEXT NOT NULL,
	origin TEXT NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('pending', 'saved', 'dismissed')),
	item_name TEXT,
	created_at INTEGER NOT NULL,
	closed_at INTEGER
);
CREATE UNIQUE INDEX vault_setups_pending_name ON vault_setups (name) WHERE status = 'pending';
CREATE INDEX vault_setups_status ON vault_setups (status, channel, created_at);
`;

const BROWSER = `
CREATE TABLE browser_tasks (
	id TEXT PRIMARY KEY,
	conversation_id INTEGER NOT NULL UNIQUE,
	title TEXT NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('running', 'success', 'failure', 'error', 'cancelled')),
	message TEXT,
	images TEXT NOT NULL DEFAULT '',
	domains TEXT NOT NULL DEFAULT '',
	started_at INTEGER NOT NULL,
	completed_at INTEGER
);
CREATE INDEX browser_tasks_started ON browser_tasks (started_at);
CREATE TABLE browser_sessions (
	id TEXT PRIMARY KEY,
	task_id TEXT NOT NULL REFERENCES browser_tasks (id),
	writer INTEGER NOT NULL CHECK (writer IN (0, 1)),
	status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
	opened_at INTEGER NOT NULL,
	closed_at INTEGER
);
CREATE UNIQUE INDEX browser_sessions_one_writer ON browser_sessions (writer) WHERE writer = 1 AND status = 'open';
CREATE INDEX browser_sessions_task ON browser_sessions (task_id, status);
CREATE TABLE browser_images (
	id TEXT PRIMARY KEY,
	task_id TEXT NOT NULL REFERENCES browser_tasks (id),
	label TEXT NOT NULL,
	media_type TEXT NOT NULL,
	byte_size INTEGER NOT NULL,
	sha256 TEXT NOT NULL,
	key TEXT NOT NULL,
	source TEXT NOT NULL CHECK (source IN ('viewport', 'full_page', 'element', 'image_resource')),
	created_at INTEGER NOT NULL
);
CREATE INDEX browser_images_task ON browser_images (task_id);
`;

const RUN_STARTED_AT = `
ALTER TABLE routine_runs ADD COLUMN started_at INTEGER;
UPDATE routine_runs SET started_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE status = 'running';
`;

const CONVERSATION_MODES = `
CREATE TABLE conversation_modes (
	conversation_id INTEGER PRIMARY KEY,
	mode TEXT NOT NULL CHECK (mode IN ('chat', 'routine', 'browser'))
);
INSERT OR IGNORE INTO conversation_modes (conversation_id, mode)
	SELECT conversation_id, 'browser' FROM browser_tasks;
INSERT OR IGNORE INTO conversation_modes (conversation_id, mode)
	SELECT conversation_id, 'routine' FROM routines WHERE conversation_id IS NOT NULL;
`;

const SESSION_VAULT_FILLED = `
ALTER TABLE browser_sessions ADD COLUMN vault_filled INTEGER NOT NULL DEFAULT 0;
UPDATE browser_sessions SET vault_filled = 1 WHERE status = 'open' AND id IN (
	SELECT json_extract(detail, '$.session_id') FROM audit WHERE action = 'fill_from_vault'
);
`;

const SANDBOX_SESSIONS = `
CREATE TABLE sandbox_sessions (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, ended_at INTEGER);
`;

const SANDBOX_HOSTS = `
CREATE TABLE sandbox_hosts (host TEXT PRIMARY KEY, approved_at INTEGER NOT NULL);
`;

const SANDBOX_PORTS = `
CREATE TABLE sandbox_ports (token TEXT PRIMARY KEY, session_id TEXT NOT NULL, port INTEGER NOT NULL, created_at INTEGER NOT NULL);
`;

const MIGRATIONS = [
	INITIAL_TABLES,
	MEMORY_SLOTS,
	APPROVALS_AND_AUDIT,
	VAULT,
	BROWSER,
	RUN_STARTED_AT,
	CONVERSATION_MODES,
	SESSION_VAULT_FILLED,
	SANDBOX_SESSIONS,
	SANDBOX_HOSTS,
	SANDBOX_PORTS,
];

export async function openDb(
	storage: ConstructorParameters<typeof DurableObjectSqliteDatabase>[0],
): Promise<Db> {
	const db = new DurableObjectSqliteDatabase(storage);
	await db.exec(
		"CREATE TABLE IF NOT EXISTS app_schema (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)",
	);
	const current =
		(await db.get<{ version: number }>("SELECT version FROM app_schema WHERE id = 1"))?.version ?? 0;
	for (const [index, sql] of MIGRATIONS.entries()) {
		const version = index + 1;
		if (version <= current) continue;
		await db.transaction(async (tx) => {
			await tx.exec(sql);
			await tx.run(
				"INSERT INTO app_schema (id, version) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET version = excluded.version",
				version,
			);
		});
	}
	return db;
}
