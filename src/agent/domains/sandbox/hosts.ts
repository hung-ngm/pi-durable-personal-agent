import type { SandboxHost } from "@pi-agent/contracts";
import type { Db } from "#agent/core/db";
import { dnsName } from "#lib/parse";

export const MAX_HOSTS = 5;

const DIGITS = /^\d+$/;
const IPV6 = /^\[?[0-9a-f.]*:[0-9a-f.]*:[0-9a-f:.]*\]?$/;

export type Host = string & { readonly brand: "Host" };

export const canonicalHost = (hostname: string): string => hostname.toLowerCase().replace(/\.$/, "");

export const isIpAddress = (host: string): boolean =>
	IPV6.test(host) || DIGITS.test(host.split(".").at(-1) ?? "");

const isHost = (host: string): host is Host => dnsName(host);

export function parseHost(name: string): { ok: true; host: Host } | { ok: false; error: string } {
	const host = canonicalHost(name.trim());
	const refuse = (why: string) => ({ ok: false as const, error: `${JSON.stringify(name)} ${why}` });
	if (host.includes("*")) return refuse("is a wildcard. Approve each exact name.");
	if (isIpAddress(host)) return refuse("is an IP address. Only DNS names can be approved.");
	if (/[:/]/.test(host)) return refuse("has a port or a path. Give the bare host name, such as example.com.");
	if (!host.includes(".")) return refuse("has no dot. Give the full name, such as registry.npmjs.org.");
	return isHost(host) ? { ok: true, host } : refuse("is not a DNS name.");
}

export function listHosts(db: Db): Promise<SandboxHost[]> {
	return db.all<SandboxHost>("SELECT host, approved_at AS approvedAt FROM sandbox_hosts ORDER BY host");
}

export async function removeHost(db: Db, host: Host): Promise<boolean> {
	return (await db.runCounted("DELETE FROM sandbox_hosts WHERE host = ?", host)) > 0;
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
