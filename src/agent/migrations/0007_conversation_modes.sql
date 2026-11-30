CREATE TABLE conversation_modes (
	conversation_id INTEGER PRIMARY KEY,
	mode TEXT NOT NULL CHECK (mode IN ('chat', 'routine', 'browser'))
);
INSERT OR IGNORE INTO conversation_modes (conversation_id, mode)
	SELECT conversation_id, 'browser' FROM browser_tasks;
INSERT OR IGNORE INTO conversation_modes (conversation_id, mode)
	SELECT conversation_id, 'routine' FROM routines WHERE conversation_id IS NOT NULL;
