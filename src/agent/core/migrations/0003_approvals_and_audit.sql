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
