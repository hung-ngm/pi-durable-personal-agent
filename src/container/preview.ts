import { PORT_HEADER, SESSION_HEADER } from "./protocol";

const TOKEN_PATTERN = /^[0-9a-f]{40}$/;

export type PreviewHost = { kind: "app" } | { kind: "preview"; token: string | null };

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
	return { kind: "preview", token: TOKEN_PATTERN.test(label) ? label : null };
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
