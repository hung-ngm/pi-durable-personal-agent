import { handleOf } from "../../../shared/contracts";
import { fromBinaryString, toBinaryString } from "../../lib/encoding";
import { type EffectOutcome, type Effects, recordBlocked } from "../audit";
import type { Db } from "../db";
import { logTiming } from "../tool-timing";
import { NAME_PATTERN } from "../vault/parse";
import type { Opened } from "../vault/store";
import type { Vault } from "../vault/vault";
import { allowedHosts, canonicalHost, isIpAddress } from "./hosts";

export const DENIED_HEADER = "x-sandbox-denied";
export const SECRET_ACTION = "sandbox_secret";
export const MAX_SECRET_RESPONSE_BYTES = 10 * 1024 * 1024;
export const SECRET_TIME_LIMIT_MS = 600_000;

const PORTS = new Set(["", "80", "443"]);
const LISTABLE = /^[a-z0-9.:[\]-]{1,253}$/;
const HANDLE = /\{\{vault:([^{}]{1,64})\}\}/g;
const HEADER_VALUE = /^[\x21-\x7e][\x20-\x7e]{6,}[\x21-\x7e]$/;
const DECODED_CODINGS = new Set(["identity", "gzip", "br"]);
const NULL_BODY = new Set([204, 205, 304]);
const UNMASKED_HEADERS = new Set(["content-length", "content-encoding", DENIED_HEADER]);

export type Egress =
	| { kind: "deny"; code: "host" | "scheme" | "secret"; reason: string }
	| { kind: "forward"; secrets: readonly string[] };

const deny = (code: "host" | "scheme" | "secret", reason: string): Egress => ({ kind: "deny", code, reason });

const listed = (names: readonly string[]) => names.map(handleOf).join(", ");

export function handlesIn(headers: Headers): string[] {
	const names = new Set<string>();
	for (const [, value] of headers)
		for (const [, name] of value.matchAll(HANDLE))
			if (name !== undefined && NAME_PATTERN.test(name)) names.add(name);
	return [...names];
}

export function planEgress(url: URL, headers: Headers, allowed: ReadonlySet<string>): Egress {
	if (url.protocol !== "https:" && url.protocol !== "http:")
		return deny("scheme", `The sandbox reaches only http and https, not ${url.protocol}.`);
	const host = canonicalHost(url.hostname);
	if (!PORTS.has(url.port))
		return deny("host", `The sandbox reaches only ports 80 and 443, not ${host}:${url.port}.`);
	if (isIpAddress(host))
		return deny(
			"host",
			`${host} is an IP address. The sandbox reaches only DNS names that the owner approved with sandbox_allow_host.`,
		);
	if (!allowed.has(host))
		return deny(
			"host",
			`${host} is not an approved host. Ask the owner to approve it with sandbox_allow_host, then run the command again.`,
		);
	const secrets = handlesIn(headers);
	if (secrets.length > 0 && url.protocol !== "https:")
		return deny("secret", `${listed(secrets)} goes only over https. Nothing was sent to ${host}.`);
	if (secrets.length > 0 && headers.has("upgrade"))
		return deny(
			"secret",
			`A request that carries ${listed(secrets)} cannot upgrade its connection. Nothing was sent.`,
		);
	return { kind: "forward", secrets };
}

export type EgressDeps = {
	db: Db;
	now(): number;
	id(): string;
	send(request: Request, timeLimitMs?: number): Promise<Response>;
	denied(host: string): void;
	vault: Pick<Vault, "openSecret" | "mask">;
	effects: Effects;
};

type Logged = (decision: string, status: number) => void;

type Sent = { response: Response; outcome: EffectOutcome; decision: string };

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);

const denial = (code: string, reason: string) =>
	new Response(`${reason}\n`, { status: 403, headers: { [DENIED_HEADER]: code } });

export async function egress(deps: EgressDeps, request: Request): Promise<Response> {
	const begin = deps.now();
	const url = new URL(request.url);
	const host = canonicalHost(url.hostname);
	const logged = (decision: string, status: number, secrets: number) =>
		logTiming({ event: "sandbox_egress", host, decision, status, secrets, ms: deps.now() - begin });
	const allowed = await allowedHosts(deps.db);
	const plan = planEgress(url, request.headers, allowed);
	if (plan.kind === "deny") {
		const secrets = plan.code === "secret" ? handlesIn(request.headers) : [];
		if (plan.code === "secret") await refuse(deps, request, url, secrets, plan.reason);
		if (!allowed.has(host) && LISTABLE.test(host)) deps.denied(host);
		logged(`deny_${plan.code}`, 403, secrets.length);
		return denial(plan.code, plan.reason);
	}
	if (plan.secrets.length > 0)
		return withSecrets(deps, request, url, plan.secrets, (decision, status) =>
			logged(decision, status, plan.secrets.length),
		);
	let response: Response;
	try {
		response = await deps.send(request);
	} catch (error) {
		logged("unreachable", 502, 0);
		return new Response(`The request to ${host} failed: ${errorText(error)}\n`, { status: 502 });
	}
	logged("forward", response.status, 0);
	if (!response.headers.has(DENIED_HEADER)) return response;
	const headers = new Headers(response.headers);
	headers.delete(DENIED_HEADER);
	return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

const secretDetail = (request: Request, url: URL, names: readonly string[]) =>
	JSON.stringify({ secrets: names, origin: url.origin, method: request.method, path: url.pathname });

async function refuse(
	deps: EgressDeps,
	request: Request,
	url: URL,
	names: readonly string[],
	reason: string,
): Promise<void> {
	const { mask } = deps.vault;
	const entry = {
		key: `${SECRET_ACTION}:${deps.id()}`,
		action: SECRET_ACTION,
		detail: mask(secretDetail(request, url, names)),
		startedAt: deps.now(),
	};
	await recordBlocked(deps.db, entry, mask(reason));
}

function headerValue(
	name: string,
	opened: Opened,
): { ok: true; value: string } | { ok: false; reason: string } {
	const handle = handleOf(name);
	if (!opened.ok)
		return { ok: false, reason: `The vault refused ${handle}: ${opened.error} Nothing was sent.` };
	const { payload } = opened;
	if (payload.kind !== "note")
		return {
			ok: false,
			reason: `${handle} is a ${payload.kind} secret. Only a note secret goes into a header. Nothing was sent.`,
		};
	if (!HEADER_VALUE.test(payload.value))
		return {
			ok: false,
			reason: `${handle} cannot go into a header: a value must be 8 or more printable ASCII characters with no space at either end. Nothing was sent.`,
		};
	return { ok: true, value: payload.value };
}

function swapped(request: Request, values: ReadonlyMap<string, string>): Request {
	const headers = new Headers(request.headers);
	for (const [name, value] of request.headers)
		headers.set(
			name,
			value.replace(HANDLE, (handle, found: string) => values.get(found) ?? handle),
		);
	headers.set("accept-encoding", "gzip, br");
	headers.delete("range");
	headers.delete("if-range");
	return new Request(request, { headers });
}

async function withSecrets(
	deps: EgressDeps,
	request: Request,
	url: URL,
	names: readonly string[],
	logged: Logged,
): Promise<Response> {
	const values = new Map<string, string>();
	for (const name of names) {
		const value = headerValue(
			name,
			await deps.vault.openSecret(name, { kind: "sandbox", origin: url.origin }),
		);
		if (!value.ok) {
			await refuse(deps, request, url, [name], value.reason);
			logged("deny_secret", 403);
			return denial("secret", value.reason);
		}
		values.set(name, value.value);
	}
	const host = canonicalHost(url.hostname);
	const effect = await deps.effects.run(
		{
			key: `${SECRET_ACTION}:${deps.id()}`,
			action: SECRET_ACTION,
			detail: secretDetail(request, url, names),
		},
		() => answer(deps, swapped(request, values), host),
		(sent) => sent.outcome,
	);
	if (!effect.ran) {
		logged("unreachable", 502);
		return new Response(null, { status: 502 });
	}
	logged(effect.value.decision, effect.value.response.status);
	return effect.value.response;
}

async function readUpTo(
	body: ReadableStream<Uint8Array> | null,
	limit: number,
): Promise<{ chunks: Uint8Array[]; bytes: number } | null> {
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	if (body === null) return { chunks, bytes };
	const reader = body.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return { chunks, bytes };
		bytes += value.byteLength;
		if (bytes > limit) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
}

async function answer(deps: EgressDeps, request: Request, host: string): Promise<Sent> {
	const { mask } = deps.vault;
	const failed = (decision: string, outcome: string, text?: string): Sent => ({
		response: new Response(text === undefined ? null : mask(text), { status: 502 }),
		outcome: { status: "failed", outcome },
		decision,
	});
	let response: Response;
	try {
		response = await deps.send(request, SECRET_TIME_LIMIT_MS);
	} catch (error) {
		const why = errorText(error);
		return failed("unreachable", why, `The request to ${host} failed: ${why}\n`);
	}
	const coding = response.headers.get("content-encoding");
	if (coding !== null && !DECODED_CODINGS.has(coding)) {
		await response.body?.cancel();
		return failed("deny_encoding", "the response used a Content-Encoding that the mask cannot read");
	}
	if (response.status < 200 || response.status > 599) {
		await response.body?.cancel();
		return failed("bad_status", `the origin answered with status ${response.status}`);
	}
	if ([...response.headers.keys()].some((name) => mask(name) !== name)) {
		await response.body?.cancel();
		return failed("deny_header_name", "a response header name held a vault value");
	}
	const readAt = deps.now();
	let read: Awaited<ReturnType<typeof readUpTo>>;
	try {
		read = await readUpTo(response.body, MAX_SECRET_RESPONSE_BYTES);
	} catch (error) {
		const why = errorText(error);
		return failed("unreachable", why, `The response from ${host} failed: ${why}\n`);
	}
	if (read === null)
		return failed(
			"too_large",
			`the response passed ${MAX_SECRET_RESPONSE_BYTES} bytes, so none of it was returned`,
		);
	const maskAt = deps.now();
	const body = fromBinaryString(mask(read.chunks.map(toBinaryString).join("")));
	const headers = new Headers();
	for (const [name, value] of response.headers)
		if (!UNMASKED_HEADERS.has(name)) headers.append(name, mask(value));
	logTiming({
		event: "sandbox_mask",
		bytes: read.bytes,
		readMs: maskAt - readAt,
		maskMs: deps.now() - maskAt,
	});
	return {
		response: new Response(NULL_BODY.has(response.status) ? null : body, {
			status: response.status,
			headers,
		}),
		outcome: { status: "succeeded", outcome: `HTTP ${response.status}` },
		decision: "forward",
	};
}

export type DeniedHosts = { add(host: string): void; mark(): number; since(mark: number): string[] };

export function deniedHosts(limit = 100): DeniedHosts {
	const recent: string[] = [];
	let total = 0;
	return {
		add(host) {
			recent.push(host);
			total += 1;
			if (recent.length > limit) recent.shift();
		},
		mark: () => total,
		since: (mark) => [...new Set(recent.slice(Math.max(0, recent.length - (total - mark))))],
	};
}
