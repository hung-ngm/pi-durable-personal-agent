const CODE_TTL_MS = 10 * 60_000;
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

async function sha256(text: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function issueLinkCode(db: D1Database, userId: string, now = Date.now()) {
	const bytes = crypto.getRandomValues(new Uint8Array(10));
	const code = [...bytes].map((byte) => ALPHABET[byte % ALPHABET.length]).join("");
	const expiresAt = now + CODE_TTL_MS;
	await db.batch([
		db.prepare("delete from telegram_link_codes where user_id = ?").bind(userId),
		db
			.prepare("insert into telegram_link_codes (code_hash, user_id, expires_at) values (?, ?, ?)")
			.bind(await sha256(code), userId, expiresAt),
	]);
	return { code, expiresAt };
}

export async function redeemLinkCode(
	db: D1Database,
	code: string,
	sender: { telegramUserId: string; chatId: string },
	now = Date.now(),
): Promise<string | null> {
	const row = await db
		.prepare("delete from telegram_link_codes where code_hash = ? and expires_at > ? returning user_id")
		.bind(await sha256(code), now)
		.first<{ user_id: string }>();
	if (row === null) return null;
	await db.batch([
		db
			.prepare("delete from telegram_links where user_id = ? or telegram_user_id = ?")
			.bind(row.user_id, sender.telegramUserId),
		db
			.prepare(
				"insert into telegram_links (telegram_user_id, user_id, chat_id, linked_at) values (?, ?, ?, ?)",
			)
			.bind(sender.telegramUserId, row.user_id, sender.chatId, now),
	]);
	return row.user_id;
}

export async function linkedUser(
	db: D1Database,
	sender: { telegramUserId: string; chatId: string },
): Promise<string | null> {
	const row = await db
		.prepare("select user_id from telegram_links where telegram_user_id = ? and chat_id = ?")
		.bind(sender.telegramUserId, sender.chatId)
		.first<{ user_id: string }>();
	return row?.user_id ?? null;
}

export async function isLinked(db: D1Database, userId: string): Promise<boolean> {
	return (await db.prepare("select 1 from telegram_links where user_id = ?").bind(userId).first()) !== null;
}
