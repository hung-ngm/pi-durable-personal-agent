import type { Db } from "../db";

export const MAX_HOSTS = 5;

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DIGITS = /^\d+$/;
const IPV6 = /^\[?[0-9a-f.]*:[0-9a-f.]*:[0-9a-f:.]*\]?$/;

export type Host = string & { readonly brand: "Host" };

export const canonicalHost = (hostname: string): string => hostname.toLowerCase().replace(/\.$/, "");

export const isIpAddress = (host: string): boolean =>
	IPV6.test(host) || DIGITS.test(host.split(".").at(-1) ?? "");

const isDnsName = (host: string): host is Host =>
	host.length <= 253 && host.split(".").every((label) => LABEL.test(label));

export function parseHost(name: string): { ok: true; host: Host } | { ok: false; error: string } {
	const host = canonicalHost(name.trim());
	const refuse = (why: string) => ({ ok: false as const, error: `${JSON.stringify(name)} ${why}` });
	if (host.includes("*")) return refuse("is a wildcard. Approve each exact name.");
	if (isIpAddress(host)) return refuse("is an IP address. Only DNS names can be approved.");
	if (/[:/]/.test(host)) return refuse("has a port or a path. Give the bare host name, such as example.com.");
	if (!host.includes(".")) return refuse("has no dot. Give the full name, such as registry.npmjs.org.");
	return isDnsName(host) ? { ok: true, host } : refuse("is not a DNS name.");
}

export async function allowedHosts(db: Db): Promise<Set<string>> {
	const rows = await db.all<{ host: string }>("SELECT host FROM sandbox_hosts ORDER BY host");
	return new Set(rows.map((row) => row.host));
}

export async function allowHosts(db: Db, hosts: readonly Host[], now: number): Promise<Host[]> {
	return db.transaction(async (tx) => {
		const added: Host[] = [];
		for (const host of hosts) {
			const inserted = await tx.runCounted(
				"INSERT INTO sandbox_hosts (host, approved_at) VALUES (?, ?) ON CONFLICT DO NOTHING",
				host,
				now,
			);
			if (inserted > 0) added.push(host);
		}
		return added;
	});
}
