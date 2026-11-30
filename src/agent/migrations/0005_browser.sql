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
