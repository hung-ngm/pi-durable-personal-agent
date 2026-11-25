import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { issueLinkCode } from "../src/auth/telegram-link";
import { fakeTelegram, linkTelegram, type Session, script, signIn, until, update, webhook } from "./helpers";

const OWNER_TG = 4242;
const STRANGER_TG = 777;
const LINKED = "Linked. Text me here any time.";
const BAD_CODE = "That link code is wrong or expired. Make a new one in the web app.";

let telegram: ReturnType<typeof fakeTelegram>;
let session: Session;

beforeEach(async () => {
	telegram = fakeTelegram();
	session = await signIn();
	await linkTelegram(session, OWNER_TG);
});

afterEach(() => telegram.restore());

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("telegram webhook", () => {
	it("rejects a request with a missing or wrong secret header", async () => {
		const body = update(OWNER_TG, { text: "hello" });
		expect((await webhook(body, null)).status).toBe(401);
		expect((await webhook(body, "wrong-secret")).status).toBe(401);
	});

	it("answers the linked owner in their private chat", async () => {
		await script(session.userId, ["hi from the agent"]);
		expect((await webhook(update(OWNER_TG, { text: "hello" }))).status).toBe(200);
		await until(() => telegram.sent().includes("hi from the agent"));
		const reply = telegram.calls.find((call) => call.body.text === "hi from the agent");
		expect(reply?.body.chat_id).toBe(String(OWNER_TG));
	});

	it("turns a duplicate update into one task", async () => {
		await script(session.userId, ["only answer", "second answer"]);
		const body = update(OWNER_TG, { text: "once" });
		await webhook(body);
		await webhook(body);
		await until(() => telegram.sent().includes("only answer"));
		await pause(500);
		expect(telegram.sent().filter((text) => text !== LINKED)).toEqual(["only answer"]);
	});

	it("drops an update from an unlinked sender or a group chat", async () => {
		await script(session.userId, ["should not be sent"]);
		expect((await webhook(update(STRANGER_TG, { text: "hello" }))).status).toBe(200);
		expect((await webhook(update(OWNER_TG, { text: "hello" }, { id: -100, type: "group" }))).status).toBe(
			200,
		);
		await pause(500);
		expect(telegram.sent()).not.toContain("should not be sent");
	});

	it("links nothing for a wrong, expired or reused code", async () => {
		await webhook(update(STRANGER_TG, { text: "/start WRONGCODE" }));
		const { code: expired } = await issueLinkCode(env.DB, session.userId, Date.now() - 11 * 60_000);
		await webhook(update(STRANGER_TG, { text: `/start ${expired}` }));

		const { code } = await issueLinkCode(env.DB, session.userId);
		await webhook(update(OWNER_TG, { text: `/start ${code}` }));
		await webhook(update(STRANGER_TG, { text: `/start ${code}` }));
		expect(telegram.sent().filter((text) => text === BAD_CODE)).toHaveLength(3);

		await script(session.userId, ["owner only"]);
		await webhook(update(STRANGER_TG, { text: "am I in?" }));
		await pause(500);
		expect(telegram.sent()).not.toContain("owner only");
	});

	it("copies a photo to R2", async () => {
		await script(session.userId, ["nice photo"]);
		const body = update(OWNER_TG, { caption: "look", photo: [{ file_id: "small" }, { file_id: "large" }] });
		await webhook(body);
		const object = await env.FILES.get(`telegram/${body.update_id}`);
		expect(object?.httpMetadata?.contentType).toBe("image/jpeg");
		expect(telegram.calls.find((call) => call.method === "getFile")?.body.file_id).toBe("large");
		await until(() => telegram.sent().includes("nice photo"));
	});

	it("retries a send after Telegram's retry_after", async () => {
		await script(session.userId, ["after the wait"]);
		telegram.respond("sendMessage", {
			status: 429,
			body: { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 1 } },
		});
		const started = Date.now();
		await webhook(update(OWNER_TG, { text: "busy?" }));
		await until(() => telegram.sent().filter((text) => text === "after the wait").length === 2);
		expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
	});
});
