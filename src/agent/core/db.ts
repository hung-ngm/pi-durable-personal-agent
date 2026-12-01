import { DurableObjectSqliteDatabase } from "@earendil-works/chord/sqlite/cloudflare";
import INITIAL_TABLES from "./migrations/0001_initial_tables.sql";
import MEMORY_SLOTS from "./migrations/0002_memory_slots.sql";
import APPROVALS_AND_AUDIT from "./migrations/0003_approvals_and_audit.sql";
import VAULT from "./migrations/0004_vault.sql";
import BROWSER from "./migrations/0005_browser.sql";
import RUN_STARTED_AT from "./migrations/0006_run_started_at.sql";
import CONVERSATION_MODES from "./migrations/0007_conversation_modes.sql";
import SESSION_VAULT_FILLED from "./migrations/0008_session_vault_filled.sql";
import SANDBOX_SESSIONS from "./migrations/0009_sandbox_sessions.sql";
import SANDBOX_HOSTS from "./migrations/0010_sandbox_hosts.sql";
import SANDBOX_PORTS from "./migrations/0011_sandbox_ports.sql";
import AUDIT_PAGE from "./migrations/0012_audit_page.sql";

export type Db = DurableObjectSqliteDatabase;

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
	AUDIT_PAGE,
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
