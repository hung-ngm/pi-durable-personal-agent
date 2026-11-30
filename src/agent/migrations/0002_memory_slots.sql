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
