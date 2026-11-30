ALTER TABLE routine_runs ADD COLUMN started_at INTEGER;
UPDATE routine_runs SET started_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE status = 'running';
