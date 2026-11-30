import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issueLinkCode, redeemLinkCode } from "../../src/auth/telegram-link";
import { parsePrivateMessage, parseTap, telegramClient } from "../../src/channels/telegram/client";
import { chunkMarkdown, telegramHtml } from "../../src/channels/telegram/html";
import { parse } from "../../src/channels/telegram/markdown";
import { modelRequests, script } from "../support/agent";
import { post, type Session, signIn } from "../support/auth";
import { fakeTelegram, linkTelegram, update, webhook } from "../support/telegram";
import { until } from "../support/wait";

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

	it("skips a photo size above the download cap", async () => {
		await script(session.userId, ["sized"]);
		const photo = [
			{ file_id: "small", file_size: 90_000 },
			{ file_id: "huge", file_size: 25_000_000 },
		];
		await webhook(update(OWNER_TG, { caption: "big", photo }));
		expect(telegram.calls.find((call) => call.method === "getFile")?.body.file_id).toBe("small");
		await until(() => telegram.sent().includes("sized"));
	});

	it("answers 200 and passes the text on with a note when the photo download fails", async () => {
		await script(session.userId, ["got the text"]);
		telegram.respond("getFile", {
			status: 400,
			body: { ok: false, error_code: 400, description: "Bad Request: file is too big" },
		});
		const response = await webhook(update(OWNER_TG, { caption: "look", photo: [{ file_id: "p" }] }));
		expect(response.status).toBe(200);
		await until(() => telegram.sent().includes("got the text"));
		const [request] = (await modelRequests(session.userId)).slice(-1);
		expect(JSON.stringify(request)).toContain("look (The photo could not be downloaded.)");
	});

	it("keeps the previous link code when Telegram's getMe fails", async () => {
		const first = await post("/api/telegram/link-codes", {}, { Cookie: session.cookie });
		const { code } = (await first.json()) as { code: string };
		telegram.respond("getMe", {
			status: 502,
			body: { ok: false, error_code: 502, description: "Bad Gateway" },
		});
		const failed = await post("/api/telegram/link-codes", {}, { Cookie: session.cookie }).then(
			(response) => response.status,
			() => 500,
		);
		expect(failed).toBe(500);
		await webhook(update(OWNER_TG, { text: `/start ${code}` }));
		expect(telegram.sent().filter((text) => text === LINKED)).toHaveLength(2);
	});

	it("keeps the link code when writing the link fails", async () => {
		const { code } = await issueLinkCode(env.DB, session.userId);
		const sender = { telegramUserId: String(STRANGER_TG), chatId: String(STRANGER_TG) };
		const failing = new Proxy(env.DB, {
			get: (target, property) =>
				property === "batch"
					? () => Promise.reject(new Error("D1 is down"))
					: Reflect.get(target, property, target).bind(target),
		});
		await expect(redeemLinkCode(failing, code, sender)).rejects.toThrow("D1 is down");
		expect(await redeemLinkCode(env.DB, code, sender)).toBe(session.userId);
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

	it("answers 200 to updates with a null message, a non-array photo or a null callback query", async () => {
		const bodies = [
			{ update_id: 1, message: null },
			update(OWNER_TG, { photo: { file_id: "x" } }),
			{ update_id: 1, callback_query: null },
			{ update_id: 1, message: { from: null, chat: [] } },
			{ update_id: 1, callback_query: { id: "q", from: { id: OWNER_TG }, data: "approve:a", message: null } },
		];
		for (const body of bodies) {
			expect(parsePrivateMessage(body)).toBeNull();
			expect(parseTap(body)).toBeNull();
			expect((await webhook(body)).status).toBe(200);
		}
	});

	it("caps image captions at 1,024 characters", async () => {
		const { channel } = telegramClient("test-token");
		const image = { label: "x".repeat(2000), mediaType: "image/png", bytes: new Uint8Array([1]) };
		await channel.sendImages?.(String(OWNER_TG), [image]);
		await channel.sendImages?.(String(OWNER_TG), [image, image]);
		const photo = telegram.calls.find((call) => call.method === "sendPhoto");
		expect(photo?.body.caption).toBe("x".repeat(1024));
		const group = telegram.calls.find((call) => call.method === "sendMediaGroup");
		const media = JSON.parse(String(group?.body.media)) as { caption: string }[];
		expect(media.map((item) => item.caption.length)).toEqual([1024, 1024]);
	});

	it("refuses a file above the download cap before fetching it", async () => {
		const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			if (new Request(input, init).url.includes("/file/")) throw new Error("fetched the file");
			return Response.json({ ok: true, result: { file_path: "photos/1.jpg", file_size: 25_000_000 } });
		});
		try {
			await expect(telegramClient("token").download("file")).rejects.toThrow("too large");
		} finally {
			spy.mockRestore();
		}
	});

	it("keeps the bot token out of a failed file download error", async () => {
		const token = "123456:SECRET-TOKEN";
		const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = new Request(input, init).url;
			if (url.includes("/file/")) throw new TypeError(`fetch failed for ${url}`);
			return Response.json({ ok: true, result: { file_path: "photos/1.jpg" } });
		});
		try {
			const error = await telegramClient(token)
				.download("file")
				.then(
					() => null,
					(caught: unknown) => String(caught),
				);
			expect(error).not.toBeNull();
			expect(error).not.toContain("SECRET-TOKEN");
		} finally {
			spy.mockRestore();
		}
	});

	it("sends an answer as HTML, and once more as plain text after a 400", async () => {
		await script(session.userId, ["**Done**: run `ls` <now>"]);
		telegram.respond("sendMessage", {
			status: 400,
			body: { ok: false, error_code: 400, description: "Bad Request: can't parse entities" },
		});
		const before = telegram.calls.length;
		await webhook(update(OWNER_TG, { text: "format?" }));
		await until(() => telegram.sent().includes("Done: run ls <now>"));
		await pause(300);
		const sends = telegram.calls.slice(before).filter((call) => call.method === "sendMessage");
		expect(sends.map((call) => call.body)).toEqual([
			{ chat_id: String(OWNER_TG), text: "<b>Done</b>: run <code>ls</code> &lt;now&gt;", parse_mode: "HTML" },
			{ chat_id: String(OWNER_TG), text: "Done: run ls <now>" },
		]);
	});
});

function balanced(html: string): boolean {
	const open: string[] = [];
	for (const [, closing, name] of html.matchAll(/<(\/?)(\w+)[^>]*>/g)) {
		if (closing === "") open.push(name ?? "");
		else if (open.pop() !== name) return false;
	}
	return open.length === 0;
}

describe("telegram chunks", () => {
	it("splits a 10 KB answer with a 6 KB code block into balanced HTML of 4,096 or less", () => {
		const prose = (label: string) =>
			Array.from({ length: 40 }, (_, n) => `${label} paragraph ${n} with **bold** & <angle> text.`).join(
				"\n\n",
			);
		const code = Array.from({ length: 160 }, (_, n) => `const line${n} = "<${"x".repeat(20)}>";`).join("\n");
		const answer = `${prose("Before")}\n\n\`\`\`ts\n${code}\n\`\`\`\n\n${prose("After")}`;
		expect(answer.length).toBeGreaterThan(10_000);
		expect(code.length).toBeGreaterThan(6_000);

		const chunks = chunkMarkdown(answer, 4096);
		const html = chunks.map(telegramHtml);
		expect(chunks.length).toBeGreaterThan(2);
		for (const part of html) {
			expect(part.length).toBeLessThanOrEqual(4096);
			expect(balanced(part)).toBe(true);
		}
		const all = html.join("\n");
		for (let n = 0; n < 160; n++) expect(all).toContain(`const line${n} = &quot;&lt;`);
		for (let n = 0; n < 40; n++) expect(all).toContain(`After paragraph ${n} with <b>bold</b>`);
		expect(html.filter((part) => part.includes("<pre>")).length).toBeGreaterThan(1);
	});

	const codeText = (chunks: string[]) =>
		chunks
			.map((chunk) => {
				const blocks = parse(chunk);
				const [only] = blocks;
				return blocks.length === 1 && only?.type === "code" ? only.text : `<not one code block: ${chunk}>`;
			})
			.join("\n");

	it("splits an oversized code block of empty lines without losing them", () => {
		const chunks = chunkMarkdown(`\`\`\`\n${"\n".repeat(4100)}\`\`\``, 4096);
		expect(chunks.length).toBeGreaterThan(1);
		for (const part of chunks) expect(telegramHtml(part).length).toBeLessThanOrEqual(4096);
		expect(codeText(chunks)).toBe("\n".repeat(4099));
	});

	it("keeps the blank lines of a split code block", () => {
		const code = Array.from({ length: 300 }, (_, n) =>
			n % 3 === 0 ? "" : `line ${n} ${"x".repeat(20)}`,
		).join("\n");
		const chunks = chunkMarkdown(`\`\`\`\n${code}\n\`\`\``, 4096);
		expect(chunks.length).toBeGreaterThan(1);
		expect(codeText(chunks)).toBe(code);
	});

	it("splits a code block holding both backtick and tilde fences", () => {
		const code = Array.from({ length: 300 }, (_, n) =>
			n % 10 === 0 ? "~~~~" : n % 10 === 5 ? "`````" : `line ${n} ${"y".repeat(20)}`,
		).join("\n");
		const chunks = chunkMarkdown(`~~~~~~\n${code}\n~~~~~~`, 4096);
		expect(chunks.length).toBeGreaterThan(1);
		for (const part of chunks.map(telegramHtml)) {
			expect(part.length).toBeLessThanOrEqual(4096);
			expect(balanced(part)).toBe(true);
		}
		expect(codeText(chunks)).toBe(code);
	});

	it("keeps link URLs when an oversized paragraph falls back to plain text", () => {
		const words = (label: string) => Array.from({ length: 1000 }, (_, n) => `${label}${n}`).join(" ");
		const long = `${words("a")} [the page](https://example.com/secret-path) ${words("b")}`;
		const html = chunkMarkdown(long, 4096).map(telegramHtml);
		for (const part of html) expect(part.length).toBeLessThanOrEqual(4096);
		expect(html.join(" ").replace(/<[^>]*>/g, "")).toContain("the page (https://example.com/secret-path)");
	});

	it("keeps a fence info string from breaking out of the class attribute", () => {
		expect(telegramHtml('```ts"<b>x</b>\nconst a = 1\n```')).toBe(
			'<pre><code class="language-ts">const a = 1</code></pre>',
		);
		expect(telegramHtml("~~~c`x\nint a;\n~~~")).toBe('<pre><code class="language-c">int a;</code></pre>');
	});

	it("keeps every block of an oversized quote that starts with code", () => {
		const code = Array.from({ length: 300 }, (_, n) => `> line ${n} ${"z".repeat(20)}`).join("\n");
		const quote = `> \`\`\`\n${code}\n> \`\`\`\n>\n> the closing paragraph`;
		const html = chunkMarkdown(quote, 4096).map(telegramHtml);
		for (const part of html) expect(part.length).toBeLessThanOrEqual(4096);
		expect(html.join("\n")).toContain("the closing paragraph");
	});

	it("keeps indented lines of an oversized quote within the limit and free of escapes", () => {
		const code = Array.from({ length: 600 }, (_, n) => (n % 2 === 0 ? ">" : "> \ta.b.c.d.e.f.g.h;")).join(
			"\n",
		);
		const quote = `> \`\`\`\n${code}\n> \`\`\`\n>\n> the closing paragraph`;
		const html = chunkMarkdown(quote, 4096).map(telegramHtml);
		for (const part of html) expect(part.length).toBeLessThanOrEqual(4096);
		expect(html.join("\n")).not.toMatch(/<pre>|\\/);
		expect(html.join("\n")).toContain("a.b.c.d.e.f.g.h;");
	});

	it("drops chunks that would render as empty messages", () => {
		expect(chunkMarkdown("![](https://example.com/a.png)", 4096)).toEqual([]);
		expect(chunkMarkdown("hello\n\n![](https://example.com/a.png)", 4096)).toEqual(["hello"]);
	});

	it("splits one oversized paragraph into plain text that renders as written", () => {
		const long = Array.from({ length: 900 }, (_, n) => `w${n}*`).join(" ");
		const html = chunkMarkdown(long, 4096).map(telegramHtml);
		for (const part of html) expect(part.length).toBeLessThanOrEqual(4096);
		expect(html.join(" ")).toBe(long);
	});
});
