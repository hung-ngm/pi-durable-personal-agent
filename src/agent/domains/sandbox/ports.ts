import type { SandboxPort } from "@pi-agent/contracts";
import type { Db } from "#agent/core/db";
import type { Session } from "#container/protocol";

export const LINK_MS = 24 * 60 * 60 * 1000;

export type PreviewTarget = { port: number; sessionId: string };

function newToken(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(20));
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function openPorts(db: Db, now: number): Promise<SandboxPort[]> {
	return db.all<SandboxPort>(
		"SELECT p.port AS port, p.created_at AS createdAt FROM sandbox_ports p JOIN sandbox_sessions s ON s.id = p.session_id WHERE s.ended_at IS NULL AND p.created_at > ? ORDER BY p.port",
		now - LINK_MS,
	);
}

export function hidePreviewTokens(text: string, previewDomain: string | null): string {
	if (previewDomain === null || previewDomain === "") return text;
	const domain = previewDomain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return text.replace(new RegExp(`(?<![0-9a-fA-F])[0-9a-f]{40}(?=\\.${domain})`, "g"), "<link>");
}

export async function previewTarget(db: Db, token: string, now: number): Promise<PreviewTarget | null> {
	const row = await db.get<{ port: number; session_id: string }>(
		"SELECT p.port, p.session_id FROM sandbox_ports p JOIN sandbox_sessions s ON s.id = p.session_id WHERE p.token = ? AND s.ended_at IS NULL AND p.created_at > ?",
		token,
		now - LINK_MS,
	);
	return row === undefined ? null : { port: row.port, sessionId: row.session_id };
}

export async function exposePort(db: Db, session: Session, port: number, now: number): Promise<string> {
	return db.transaction(async (tx) => {
		const found = await tx.get<{ token: string }>(
			"SELECT token FROM sandbox_ports WHERE session_id = ? AND port = ? AND created_at > ? ORDER BY created_at DESC LIMIT 1",
			session.id,
			port,
			now - LINK_MS,
		);
		if (found !== undefined) return found.token;
		const token = newToken();
		await tx.run(
			"INSERT INTO sandbox_ports (token, session_id, port, created_at) VALUES (?, ?, ?, ?)",
			token,
			session.id,
			port,
			now,
		);
		return token;
	});
}
