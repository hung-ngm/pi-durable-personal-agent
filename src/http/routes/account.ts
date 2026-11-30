import type { LinkCode, Me } from "../../../shared/contracts";
import { isLinked, issueLinkCode } from "../../auth/telegram-link";
import { telegramClient } from "../../channels/telegram/client";
import { googleClient } from "../../integrations/google";
import { type Route, route } from "../router";

export const accountRoutes: Route[] = [
	route("GET", "/api/me", async ({ env, owner }) =>
		Response.json({ email: owner.email, telegramLinked: await isLinked(env.DB, owner.userId) } satisfies Me),
	),
	route("GET", "/api/google", async ({ env, owner }) =>
		Response.json(await googleClient(env, owner.userId).link()),
	),
	route("POST", "/api/telegram/link-codes", async ({ env, owner }) => {
		const username = await telegramClient(env.TELEGRAM_BOT_TOKEN).username();
		const { code, expiresAt } = await issueLinkCode(env.DB, owner.userId);
		const link: LinkCode = { code, expiresAt, username, url: `https://t.me/${username}?start=${code}` };
		return Response.json(link, { status: 201 });
	}),
];
