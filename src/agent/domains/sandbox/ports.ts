import { PORT_HEADER, SESSION_HEADER, type Session } from "../../../sandbox/user-sandbox";
import type { Db } from "../../db";

export const LINK_MS = 24 * 60 * 60 * 1000;

const TOKEN = /^[0-9a-f]{40}$/;

export type PreviewHost = { kind: "app" } | { kind: "preview"; token: string | null };
export type PreviewTarget = { port: number; sessionId: string };

export function previewDomain(configured: string | undefined, appUrl: string): string | null {
	const domain = (configured ?? "").trim().toLowerCase().replace(/\.$/, "");
	if (domain === "") return null;
	const app = new URL(appUrl).hostname;
	return app === domain || app.endsWith(`.${domain}`) ? null : domain;
}

export function previewHost(hostname: string, domain: string | null): PreviewHost {
	if (domain === null) return { kind: "app" };
	const host = hostname.toLowerCase().replace(/\.$/, "");
	if (host === domain) return { kind: "preview", token: null };
	if (!host.endsWith(`.${domain}`)) return { kind: "app" };
	const label = hostname.slice(0, host.length - domain.length - 1);
	return { kind: "preview", token: TOKEN.test(label) ? label : null };
}

export function previewRequest(request: Request, port: number, sessionId: string): Request {
	const url = new URL(request.url);
	url.protocol = "http:";
	const forwarded = new Request(url, request);
	forwarded.headers.set(PORT_HEADER, String(port));
	forwarded.headers.set(SESSION_HEADER, sessionId);
	return forwarded;
}

export function previewLink(token: string, domain: string, appUrl: string): string {
	const link = new URL(appUrl);
	link.hostname = `${token}.${domain}`;
	return `${link.origin}/`;
}

function newToken(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(20));
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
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
