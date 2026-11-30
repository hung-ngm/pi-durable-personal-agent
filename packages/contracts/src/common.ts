export type Me = { email: string; telegramLinked: boolean };

export type ApiError = { error: string; code?: string };

export type LinkCode = { code: string; url: string; username: string; expiresAt: number };

export type GoogleLink =
	| { status: "unlinked" }
	| { status: "linked"; accountId: string; email: string; missingScopes: string[] };

export type ChannelId = "web" | "telegram";
