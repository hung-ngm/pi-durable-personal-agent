export type { GoogleLink } from "../../shared/contracts";

export type GoogleError = "unlinked" | "relink" | "rate_limited" | "failed";

export type GoogleResult =
	| { ok: true; value: unknown }
	| { ok: false; error: GoogleError; status?: number; detail: string };
