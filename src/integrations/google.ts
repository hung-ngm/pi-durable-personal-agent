import { arr, compile, obj, opt, str, type Validator } from "@earendil-works/pi-schema";
import type { Account } from "better-auth";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { refreshAccessToken } from "better-auth/oauth2";
import type { GoogleLink } from "../../shared/contracts";
import { getAuth } from "../auth/auth";
import { GOOGLE_SCOPES } from "../auth/options";
import { fromBase64Url } from "../lib/encoding";

export type GoogleError = "unlinked" | "relink" | "rate_limited" | "failed";

export type GoogleFailure = { ok: false; error: GoogleError; status?: number; detail: string };

export type GoogleResult<T> = { ok: true; value: T } | GoogleFailure;

export type JsonPost = { method: "POST"; body: unknown };

export type Google = {
	link(): Promise<GoogleLink>;
	call<T>(url: string, response: Validator<T>, init?: JsonPost): Promise<GoogleResult<T>>;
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
	obj(
		{ error: obj({ message: opt(str()), errors: Reasons, details: Reasons }, { open: true }) },
		{ open: true },
	),
);

type Token = { kind: "ok"; token: string } | { kind: "unlinked" | "relink" | "transient"; detail: string };

const TRANSIENT: Token = { kind: "transient", detail: "getting a Google token failed, try again" };

const isRevoked = (cause: unknown) =>
	typeof cause === "object" && cause !== null && "error" in cause && cause.error === "invalid_grant";

const IdToken = compile(obj({ email: str() }, { open: true }));

function reasons(body: unknown): string[] {
	if (!ErrorBody.check(body)) return [];
	const { errors = [], details = [] } = body.error;
	return [...errors, ...details].flatMap((item) => (item.reason === undefined ? [] : [item.reason]));
}

function messageOf(body: unknown): string {
	const message = ErrorBody.check(body) ? body.error.message : undefined;
	return message === undefined ? "" : `: ${message.slice(0, 200)}`;
}

function emailOf(idToken: string | null | undefined): string {
	const payload = idToken?.split(".")[1];
	if (payload === undefined) return "";
	try {
		const claims: unknown = JSON.parse(new TextDecoder().decode(fromBase64Url(payload)));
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

	const decrypt = async (data: string) => symmetricDecrypt({ key: (await auth.$context).secretConfig, data });
	const encrypt = async (data: string) => symmetricEncrypt({ key: (await auth.$context).secretConfig, data });

	async function stored(row: Account, rejected: string | undefined): Promise<string | undefined> {
		const token = row.accessToken ? await decrypt(row.accessToken) : undefined;
		return token && token !== rejected ? token : undefined;
	}

	async function refresh(row: Account): Promise<Token> {
		if (!row.refreshToken) return { kind: "relink", detail: "there is no refresh token" };
		try {
			const tokens = await refreshAccessToken({
				refreshToken: await decrypt(row.refreshToken),
				options: { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET },
				tokenEndpoint: "https://oauth2.googleapis.com/token",
			});
			if (!tokens.accessToken) return TRANSIENT;
			await (await auth.$context).internalAdapter.updateAccount(row.id, {
				accessToken: await encrypt(tokens.accessToken),
				accessTokenExpiresAt: tokens.accessTokenExpiresAt,
				...(tokens.refreshToken ? { refreshToken: await encrypt(tokens.refreshToken) } : {}),
				...(tokens.idToken ? { idToken: tokens.idToken } : {}),
			});
			return { kind: "ok", token: tokens.accessToken };
		} catch (cause) {
			return isRevoked(cause) ? { kind: "relink", detail: "Google revoked access" } : TRANSIENT;
		}
	}

	let refreshing: Promise<Token> | undefined;
	async function accessToken(rejected?: string): Promise<Token> {
		let row: Account | undefined;
		try {
			row = await account();
			if (row === undefined) return { kind: "unlinked", detail: "Google is not linked" };
			const token = await stored(row, rejected);
			if (token !== undefined) return { kind: "ok", token };
		} catch {
			return TRANSIENT;
		}
		refreshing ??= refresh(row).finally(() => {
			refreshing = undefined;
		});
		return refreshing;
	}

	const send = (url: string, init: JsonPost | undefined, token: string) =>
		fetch(url, {
			...(init === undefined
				? { headers: { Authorization: `Bearer ${token}` } }
				: {
						method: init.method,
						headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
						body: JSON.stringify(init.body),
					}),
			signal: AbortSignal.timeout(30_000),
		});

	const relink = (detail: string): GoogleFailure => ({ ok: false, error: "relink", detail });
	const failure = ({ kind, detail }: Exclude<Token, { kind: "ok" }>): GoogleFailure =>
		kind === "relink"
			? relink(detail)
			: { ok: false, error: kind === "unlinked" ? "unlinked" : "failed", detail };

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
		async call(url, response, init) {
			const first = await accessToken();
			if (first.kind !== "ok") return failure(first);
			let reply = await send(url, init, first.token).catch(() => undefined);
			if (reply?.status === 401) {
				const second = await accessToken(first.token);
				if (second.kind !== "ok") return failure(second);
				reply = await send(url, init, second.token).catch(() => undefined);
				if (reply?.status === 401) return relink("Google rejected a fresh token");
			}
			if (reply === undefined) return { ok: false, error: "failed", detail: "network error" };
			const body: unknown = reply.status === 204 ? null : await reply.json().catch(() => undefined);
			if (reply.ok)
				return response.check(body)
					? { ok: true, value: body }
					: { ok: false, error: "failed", detail: "unexpected response" };
			const status = reply.status;
			const why = reasons(body);
			if (status === 403 && why.some((reason) => SCOPE_REASONS.has(reason)))
				return relink("a scope is missing");
			if (status === 429 || why.some((reason) => RATE_REASONS.has(reason)))
				return { ok: false, error: "rate_limited", status, detail: `HTTP ${status}${messageOf(body)}` };
			return { ok: false, error: "failed", status, detail: `HTTP ${status}${messageOf(body)}` };
		},
	};
}
