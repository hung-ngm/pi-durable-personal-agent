const base = process.argv[2];
if (base === undefined) throw new Error("Usage: bun scripts/telegram-webhook.ts <https base url>");

const vars = Object.fromEntries(
	(
		await Bun.file(".dev.vars")
			.text()
			.catch(() => "")
	)
		.split("\n")
		.map((line) => /^([A-Z_]+)=(.*)$/.exec(line.trim()))
		.filter((match) => match !== null)
		.map((match) => [match[1], match[2]]),
);
const token = process.env.TELEGRAM_BOT_TOKEN ?? vars.TELEGRAM_BOT_TOKEN;
const secret = process.env.TELEGRAM_WEBHOOK_SECRET ?? vars.TELEGRAM_WEBHOOK_SECRET;
if (!token || !secret) throw new Error("Set TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET");

const response = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
	method: "POST",
	headers: { "Content-Type": "application/json" },
	body: JSON.stringify({
		url: new URL("/api/telegram/webhook", base).href,
		secret_token: secret,
		allowed_updates: ["message", "callback_query"],
		drop_pending_updates: true,
	}),
});
console.log(response.status, await response.text());
