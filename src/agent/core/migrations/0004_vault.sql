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
