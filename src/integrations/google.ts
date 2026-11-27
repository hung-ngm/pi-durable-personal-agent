import { arr, compile, obj, opt, str } from "@earendil-works/pi-schema";
import type { GoogleLink } from "../../shared/contracts";
import { getAuth } from "../auth/auth";
import { GOOGLE_SCOPES } from "../auth/options";
import type { GoogleResult } from "./google-types";

export type Google = {
	link(): Promise<GoogleLink>;
	call(url: string, init?: RequestInit): Promise<GoogleResult>;
};

const RATE_REASONS = new Set([
	"rateLimitExceeded",
	"userRateLimitExceeded",
	"quotaExceeded",
	"RATE_LIMIT_EXCEEDED",
]);
const SCOPE_REASONS = new Set(["insufficientPermissions", "ACCESS_TOKEN_SCOPE_INSUFFICIENT"]);

const Reasons = opt(arr(obj({ reason: opt(str()) }, { open: true })));

const ErrorBody = compile(
	obj({ error: obj({ errors: Reasons, details: Reasons }, { open: true }) }, { open: true }),
);

const IdToken = compile(obj({ email: str() }, { open: true }));

function reasons(body: unknown): string[] {
	if (!ErrorBody.check(body)) return [];
	const { errors = [], details = [] } = body.error;
	return [...errors, ...details].flatMap((item) => (item.reason === undefined ? [] : [item.reason]));
}

function emailOf(idToken: string | null | undefined): string {
	const payload = idToken?.split(".")[1];
	if (payload === undefined) return "";
	try {
		const claims: unknown = JSON.parse(atob(payload.replaceAll("-", "+").replaceAll("_", "/")));
		return IdToken.check(claims) ? claims.email : "";
	} catch {
		return "";
	}
}

export function googleClient(env: Env, userId: string): Google {
	const auth = getAuth(env);
	const account = async () =>
		(await (await auth.$context).internalAdapter.findAccounts(userId)).find(
			(candidate) => candidate.providerId === "google",
		);

	async function accessToken(accountId: string, refresh: boolean): Promise<string | undefined> {
		const body = { accountId, userId };
		try {
			const tokens = refresh
				? await auth.api.refreshToken({ body })
				: await auth.api.getAccessToken({ body });
			return tokens.accessToken || undefined;
		} catch {
			return undefined;
		}
	}

	const send = (url: string, init: RequestInit, token: string) =>
		fetch(url, {
			...init,
			headers: { ...Object.fromEntries(new Headers(init.headers)), Authorization: `Bearer ${token}` },
			signal: AbortSignal.timeout(30_000),
		});

	const relink = (detail: string): GoogleResult => ({ ok: false, error: "relink", detail });

	return {
		async link() {
			const row = await account();
			if (row === undefined) return { status: "unlinked" };
			const granted = new Set((row.scope ?? "").split(/[ ,]/));
			return {
				status: "linked",
				accountId: row.id,
				email: emailOf(row.idToken),
				missingScopes: GOOGLE_SCOPES.filter((scope) => !granted.has(scope)),
			};
		},
		async call(url, init = {}) {
			const row = await account();
			if (row === undefined) return { ok: false, error: "unlinked", detail: "Google is not linked" };
			let token = await accessToken(row.id, false);
			if (token === undefined) return relink("no valid access token");
			let response = await send(url, init, token).catch(() => undefined);
			if (response?.status === 401) {
				token = await accessToken(row.id, true);
				if (token === undefined) return relink("the refresh failed");
				response = await send(url, init, token).catch(() => undefined);
				if (response?.status === 401) return relink("Google rejected a fresh token");
			}
			if (response === undefined) return { ok: false, error: "failed", detail: "network error" };
			const body: unknown = response.status === 204 ? null : await response.json().catch(() => undefined);
			if (response.ok) return { ok: true, value: body };
			const status = response.status;
			const why = reasons(body);
			if (status === 403 && why.some((reason) => SCOPE_REASONS.has(reason)))
				return relink("a scope is missing");
			if (status === 429 || why.some((reason) => RATE_REASONS.has(reason)))
				return { ok: false, error: "rate_limited", status, detail: `HTTP ${status}` };
			return { ok: false, error: "failed", status, detail: `HTTP ${status}` };
		},
	};
}
