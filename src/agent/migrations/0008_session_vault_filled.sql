ALTER TABLE browser_sessions ADD COLUMN vault_filled INTEGER NOT NULL DEFAULT 0;
UPDATE browser_sessions SET vault_filled = 1 WHERE status = 'open' AND id IN (
	SELECT json_extract(detail, '$.session_id') FROM audit WHERE action = 'fill_from_vault'
);
