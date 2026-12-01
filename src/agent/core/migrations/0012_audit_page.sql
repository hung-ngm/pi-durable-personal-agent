DROP INDEX audit_started;
CREATE INDEX audit_page ON audit (started_at DESC, key DESC);
