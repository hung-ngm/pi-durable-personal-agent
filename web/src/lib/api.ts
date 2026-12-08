import type { EntryLoader } from "@earendil-works/pi-durable";
import type {
	Activity,
	ApiError,
	AuditPage,
	EntryPage,
	GoogleLink,
	LinkCode,
	Me,
	Memory,
	PersonalInfo,
	VaultItem,
	VaultPayload,
	VaultSetup,
	WorkstreamContent,
} from "@pi-agent/contracts";
import { query, useQuery } from "./store";

type Method = "GET" | "POST" | "PUT" | "DELETE";

export type Failure = { ok: false; status: number; error: string; code: string | undefined };

export type Reply<T> = { ok: true; status: number; body: T } | Failure;

export type ActionReply = { ok: true; status: number } | Failure;

export type OnReply = (reply: ActionReply) => void | Promise<void>;

async function request(
	method: Method,
	path: string,
	body: unknown,
	idempotencyKey: string | undefined,
): Promise<Response | Failure> {
	const headers: Record<string, string> = {};
	if (body !== undefined) headers["Content-Type"] = "application/json";
	if (idempotencyKey !== undefined) headers["Idempotency-Key"] = idempotencyKey;
	const response = await fetch(path, {
		method,
		headers,
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	}).catch(() => undefined);
	if (response === undefined) return { ok: false, status: 0, error: "Network error", code: undefined };
	if (response.ok) return response;
	const parsed: Partial<ApiError> | null = await response.json().catch(() => null);
	return {
		ok: false,
		status: response.status,
		error: parsed?.error ?? `Request failed (${response.status}).`,
		code: parsed?.code,
	};
}

async function sendJson<T>(method: Method, path: string, body?: unknown): Promise<Reply<T>> {
	const response = await request(method, path, body, undefined);
	if (!(response instanceof Response)) return response;
	const parsed: T | undefined = await response.json().catch(() => undefined);
	return parsed === undefined
		? { ok: false, status: response.status, error: `Unreadable reply (${response.status}).`, code: undefined }
		: { ok: true, status: response.status, body: parsed };
}

async function sendAction(
	method: Method,
	path: string,
	body?: unknown,
	idempotencyKey?: string,
): Promise<ActionReply> {
	const response = await request(method, path, body, idempotencyKey);
	return response instanceof Response ? { ok: true, status: response.status } : response;
}

export const me = query<Me | null>("/api/me", { fallback: null });

export const sendSignInCode = (email: string) =>
	sendAction("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });

export const signIn = (email: string, otp: string) =>
	sendAction("POST", "/api/auth/sign-in/email-otp", { email, otp });

export const signOut = () => sendAction("POST", "/api/auth/sign-out", {});

export const useGoogleLink = () => useQuery<GoogleLink>("/api/google");

export const linkGoogle = () =>
	sendJson<{ url?: string }>("POST", "/api/auth/link-social", {
		provider: "google",
		callbackURL: "/settings",
		errorCallbackURL: "/settings",
	});

export const unlinkGoogle = (accountId: string) =>
	sendAction("POST", "/api/auth/unlink-account", { providerId: "google", accountId });

export const makeTelegramLinkCode = () => sendJson<LinkCode>("POST", "/api/telegram/link-codes");

export const useMemory = () => useQuery<Memory>("/api/memory", { pollMs: 5000 });

export const savePersonalInfo = (info: Partial<PersonalInfo>) =>
	sendAction("PUT", "/api/memory/personal-info", info);

export const addFact = (text: string, idempotencyKey: string) =>
	sendAction("POST", "/api/memory/facts", { text }, idempotencyKey);

export const replaceFact = (id: string, text: string) =>
	sendAction("PUT", `/api/memory/facts/${encodeURIComponent(id)}`, { text });

export const forgetFact = (id: string) => sendAction("DELETE", `/api/memory/facts/${encodeURIComponent(id)}`);

export const saveWorkstream = (id: string, content: WorkstreamContent) =>
	sendAction("PUT", `/api/memory/workstreams/${encodeURIComponent(id)}`, { content });

export const forgetWorkstream = (id: string) =>
	sendAction("DELETE", `/api/memory/workstreams/${encodeURIComponent(id)}`);

export const useActivity = () => useQuery<Activity>("/api/activity", { pollMs: 5000 });

export const loadAudit = (cursor: string) =>
	sendJson<AuditPage>("GET", `/api/activity/audit?before=${encodeURIComponent(cursor)}`);

export const removeSandboxHost = (host: string) =>
	sendAction("DELETE", `/api/sandbox/hosts/${encodeURIComponent(host)}`);

export const useVaultItems = () => useQuery<VaultItem[]>("/api/vault/items");

export type NewVaultItem = {
	name: string;
	label: string;
	origins: string[];
	payload: VaultPayload;
	setupId?: string;
};

export const addVaultItem = (item: NewVaultItem) => sendJson<VaultItem>("POST", "/api/vault/items", item);

export const deleteVaultItem = (name: string) =>
	sendAction("DELETE", `/api/vault/items/${encodeURIComponent(name)}`);

export const useVaultSetup = (id: string) =>
	useQuery<VaultSetup | null>(`/api/vault/setups/${encodeURIComponent(id)}`, { fallback: null });

export const dismissVaultSetup = (id: string) =>
	sendAction("POST", `/api/vault/setups/${encodeURIComponent(id)}/dismiss`);

export const mintLiveView = (taskId: string) =>
	sendJson<{ url?: string }>("POST", `/api/browser/tasks/${encodeURIComponent(taskId)}/live-view`);

export const stopBrowserTask = (taskId: string) =>
	sendAction("POST", `/api/browser/tasks/${encodeURIComponent(taskId)}/stop`);

export const loadEntries: EntryLoader = async (range) => {
	const params = new URLSearchParams({ order: range.order ?? "descending" });
	if (range.minEntryId !== undefined) params.set("min", String(range.minEntryId));
	if (range.maxEntryId !== undefined) params.set("max", String(range.maxEntryId));
	const response = await fetch(`/api/chat/entries?${params}`);
	if (!response.ok) throw new Error(`Loading entries failed: ${response.status}`);
	const page: EntryPage = await response.json();
	return page.more ? { items: page.entries, next: {} } : { items: page.entries };
};

export const chatSocketUrl = (from: number | undefined) =>
	`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/chat${from === undefined ? "" : `?from=${from}`}`;
