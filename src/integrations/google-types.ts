export type GoogleLink =
	| { status: "unlinked" }
	| { status: "linked"; accountId: string; email: string; missingScopes: string[] };

export type GoogleError = "unlinked" | "relink" | "rate_limited" | "failed";

export type GoogleResult =
	| { ok: true; value: unknown }
	| { ok: false; error: GoogleError; status?: number; detail: string };
