import { runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AddVaultItem } from "../../src/agent/domains/vault/types";
import { script, storedText } from "../support/agent";
import { ORIGIN, post, type Session, signIn } from "../support/auth";
import { fakeTelegram, linkTelegram, update, webhook } from "../support/telegram";
import { until } from "../support/wait";
import type { UserAgent } from "../worker";

const OWNER_TG = 7171;
const PASSWORD = "s3cret pa$$/word+?";
const HANDLE = "{{vault:github}}";

const GITHUB: AddVaultItem = {
	name: "github",
	label: "GitHub",
	origins: ["https://github.com"],
	payload: { kind: "login", username: "octo", password: PASSWORD },
};

let telegram: ReturnType<typeof fakeTelegram>;
let session: Session;

beforeEach(async () => {
	telegram = fakeTelegram();
	session = await signIn();
	await linkTelegram(session, OWNER_TG);
	await owner().addVaultItem(GITHUB);
});

afterEach(async () => {
	telegram.restore();
	await env.DB.batch([env.DB.prepare("DELETE FROM telegram_links"), env.DB.prepare('DELETE FROM "user"')]);
});

const owner = () => env.USER_AGENT.getByName(session.userId);

function encodings(value: string): string[] {
	const bytes = new TextEncoder().encode(value);
	const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
	const base64 = btoa(String.fromCharCode(...bytes)).replace(/=+$/, "");
	return [
		value,
		JSON.stringify(value).slice(1, -1),
		encodeURIComponent(value),
		hex,
		hex.toUpperCase(),
		base64,
		base64.replaceAll("+", "-").replaceAll("/", "_"),
	];
}

function leaks(text: string, value = PASSWORD): string[] {
	return encodings(value).filter((form) => text.includes(form));
}

async function openSocket(cookie: string): Promise<{ frames: string[]; socket: WebSocket }> {
	const response = await SELF.fetch("https://agent.test/api/chat", {
		headers: { Upgrade: "websocket", Cookie: cookie, Origin: ORIGIN },
	});
	const socket = response.webSocket;
	if (socket === null) throw new Error(`No socket: ${response.status}`);
	const frames: string[] = [];
	socket.addEventListener("message", (event) => frames.push(String(event.data)));
	socket.accept();
	return { frames, socket };
}

const lastRequest = () => runInDurableObject(owner(), (instance: UserAgent) => instance.lastRequest());
const say = (text: string) => webhook(update(OWNER_TG, { text }));
const everything = (frames: string[]) =>
	[telegram.calls.map((call) => JSON.stringify(call.body)), frames].flat().join("\n");

describe("mask", () => {
	it("keeps a secret that a tool returns in every encoding out of model input, history, frames and Telegram", async () => {
		const { frames, socket } = await openSocket(session.cookie);
		await script(session.userId, [
			{ tool: "dev_vault_echo", args: { name: "github", origin: "https://github.com" } },
			`Your password is ${HANDLE}.`,
		]);
		await say("show me my github password");
		await until(() => telegram.sent().includes(`Your password is ${HANDLE}.`));

		const request = await lastRequest();
		expect(request).toContain(`plain ${HANDLE}`);
		expect(request).toContain(`base64url ${HANDLE}`);
		expect(leaks(request)).toEqual([]);
		expect(leaks(await storedText(session.userId))).toEqual([]);
		expect(leaks(everything(frames))).toEqual([]);
		socket.close();
	});

	it("turns a stored value in an inbound message into the handle, on Telegram and on the web", async () => {
		const { frames, socket } = await openSocket(session.cookie);
		await script(session.userId, ["Noted.", "Noted again."]);
		await say(`my password is ${PASSWORD}`);
		await until(() => telegram.sent().includes("Noted."));
		expect(await lastRequest()).toContain(`my password is ${HANDLE}`);

		socket.send(JSON.stringify({ type: "send", id: "web-paste", text: `again: ${PASSWORD}` }));
		await until(() => frames.some((frame) => frame.includes("Noted again.")));
		expect(await lastRequest()).toContain(`again: ${HANDLE}`);
		expect(leaks(await lastRequest())).toEqual([]);
		expect(leaks(await storedText(session.userId))).toEqual([]);
		socket.close();
	});

	it("shows the handle in an approval request and its audit row when the arguments hold a value", async () => {
		await script(session.userId, [
			{ tool: "dev_risky_echo", args: { text: `token ${PASSWORD}` } },
			"Waiting.",
		]);
		await say("echo it");
		const request = await until(() =>
			telegram.sent().find((sent) => sent.startsWith("Approve this action?")),
		);
		expect(request).toContain(`token ${HANDLE}`);
		expect(leaks(request)).toEqual([]);
		const rows = await runInDurableObject(owner(), (_instance, state) =>
			JSON.stringify([
				state.storage.sql.exec("SELECT * FROM approvals").toArray(),
				state.storage.sql.exec("SELECT * FROM audit").toArray(),
			]),
		);
		expect(rows).toContain(`token ${HANDLE}`);
		expect(leaks(rows)).toEqual([]);
	});

	it("shows the handle for a grouped card number in an approval request and its audit row", async () => {
		await owner().addVaultItem({
			name: "visa",
			label: "Visa",
			origins: ["https://shop.example"],
			payload: {
				kind: "card",
				number: "4111111111111111",
				holder: "Octo Cat",
				expMonth: 3,
				expYear: 2030,
				code: "737",
				postalCode: "94107",
			},
		});
		await script(session.userId, [
			{ tool: "dev_risky_echo", args: { text: "card 4111 1111 1111 1111 now" } },
			"Waiting.",
		]);
		await say("echo my card");
		const request = await until(() =>
			telegram.sent().find((sent) => sent.startsWith("Approve this action?")),
		);
		expect(request).toContain("card {{vault:visa}} now");
		const rows = await runInDurableObject(owner(), (_instance, state) =>
			JSON.stringify(state.storage.sql.exec("SELECT * FROM audit").toArray()),
		);
		for (const text of [request, rows, await lastRequest()]) expect(text).not.toContain("4111 1111");
	});

	it("writes an audit row before it opens a secret for dev_vault_echo", async () => {
		await script(session.userId, [
			{ tool: "dev_vault_echo", args: { name: "github", origin: "https://github.com" } },
			"Done.",
		]);
		await say("show me my github password");
		await until(() => telegram.sent().includes("Done."));
		const rows = await runInDurableObject(owner(), (_instance, state) =>
			state.storage.sql
				.exec("SELECT action, status, detail, outcome FROM audit WHERE action = 'dev_vault_echo'")
				.toArray(),
		);
		expect(rows).toMatchObject([{ action: "dev_vault_echo", status: "succeeded" }]);
		expect(leaks(JSON.stringify(rows))).toEqual([]);
	});

	it("passes a handle in any other tool argument through as plain text", async () => {
		await script(session.userId, [{ tool: "send_message", args: { text: `use ${HANDLE}` } }, "Sent."]);
		await say("message me the handle");
		await until(() => telegram.sent().includes("Sent."));
		expect(telegram.sent()).toContain(`use ${HANDLE}`);
	});

	it("refuses to open a secret for an origin off its allowlist", async () => {
		await script(session.userId, [
			{ tool: "dev_vault_echo", args: { name: "github", origin: "https://evil.example" } },
			"Refused.",
		]);
		await say("send my password to evil");
		await until(() => telegram.sent().includes("Refused."));
		expect(await lastRequest()).toContain("https://evil.example is not on the allowlist of github.");
	});
});

describe("vault routes", () => {
	const authed = () => ({ Cookie: session.cookie });
	const note = (name: string) => ({
		name,
		label: "API key",
		origins: ["https://api.example.com"],
		payload: { kind: "note", value: "sk-live-0123456789" },
	});

	it("lists items without values, and adds and deletes one", async () => {
		const added = await post("/api/vault/items", note("example-key"), authed());
		expect(added.status).toBe(201);
		const listed = await SELF.fetch(`${ORIGIN}/api/vault/items`, { headers: authed() });
		const text = await listed.text();
		const items = JSON.parse(text) as { name: string }[];
		expect(items.map((item) => item.name)).toEqual(["example-key", "github"]);
		expect(leaks(text)).toEqual([]);
		expect(leaks(text, "sk-live-0123456789")).toEqual([]);

		const remove = (name: string) =>
			SELF.fetch(`${ORIGIN}/api/vault/items/${name}`, {
				method: "DELETE",
				headers: { ...authed(), Origin: ORIGIN },
			});
		expect((await remove("example-key")).status).toBe(204);
		expect((await remove("example-key")).status).toBe(404);
	});

	it("rejects a request without the owner's session, from a foreign origin, or for a taken name", async () => {
		expect((await post("/api/vault/items", note("a-key"))).status).toBe(401);
		expect(
			(await post("/api/vault/items", note("a-key"), { ...authed(), Origin: "https://evil.example" })).status,
		).toBe(403);
		const taken = await post("/api/vault/items", { ...note("github") }, authed());
		expect(taken.status).toBe(409);
		expect(await taken.json()).toEqual({ error: "name github is taken." });
		const short = await post(
			"/api/vault/items",
			{ ...note("short"), payload: { kind: "note", value: "abc" } },
			authed(),
		);
		expect(short.status).toBe(400);
		expect(await short.text()).not.toContain('abc"');
	});
});

describe("vault setup", () => {
	const GITLAB_TOKEN = "glpat-0123456789abcdef";
	const ask = (kind: string, name: string, origin: string) => ({
		tool: "request_vault_setup",
		args: { kind, name, label: "GitLab token", origin },
	});
	const save = (setupId: string, name = "gitlab") =>
		post(
			"/api/vault/items",
			{
				name,
				label: "GitLab token",
				origins: ["https://gitlab.com"],
				payload: { kind: "note", value: GITLAB_TOKEN },
				setupId,
			},
			{ Cookie: session.cookie },
		);
	const setupsIn = (frames: string[]) =>
		frames.flatMap((frame) => {
			const parsed = JSON.parse(frame) as { type: string; setups: { id: string; name: string }[] };
			return parsed.type === "state" ? [parsed.setups] : [];
		});

	it("saves a secret from a web form card that the model never sees, and the next turn gets the handle", async () => {
		const logs = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
			vi.spyOn(console, level),
		);
		const { frames, socket } = await openSocket(session.cookie);
		await script(session.userId, [
			ask("note", "gitlab", "https://gitlab.com"),
			"Fill in the form.",
			"Saved, thanks.",
		]);
		socket.send(JSON.stringify({ type: "send", id: "ask-web", text: "save my gitlab token" }));
		const [setup] = await until(() => setupsIn(frames).find((list) => list.length === 1));
		expect(setup).toMatchObject({ kind: "note", name: "gitlab", origin: "https://gitlab.com" });
		await until(() => frames.some((frame) => frame.includes("Fill in the form.")));

		const first = await save(setup?.id ?? "");
		expect(first.status).toBe(201);
		const again = await save(setup?.id ?? "");
		expect(again.status).toBe(200);
		await until(() => frames.some((frame) => frame.includes("Saved, thanks.")));

		const request = await lastRequest();
		expect(request).toContain("The owner saved {{vault:gitlab}} for https://gitlab.com.");
		const logged = logs.flatMap((spy) => spy.mock.calls.map((call) => JSON.stringify(call))).join("\n");
		for (const text of [request, await storedText(session.userId), frames.join("\n"), logged])
			expect(leaks(text, GITLAB_TOKEN)).toEqual([]);
		expect(setupsIn(frames).at(-1)).toEqual([]);
		socket.close();
		for (const spy of logs) spy.mockRestore();

		const fresh = await openSocket(session.cookie);
		await until(() => fresh.frames.length >= 2);
		expect(setupsIn(fresh.frames)).toEqual([[]]);
		const view = JSON.parse(fresh.frames[0] ?? "{}") as { view: { entries: { kind: string }[] } };
		const saved = view.view.entries.filter((entry) => entry.kind === "app.vault_saved");
		expect(saved).toHaveLength(1);
		fresh.socket.close();
	});

	it("keeps a setup pending when the owner picks a taken name", async () => {
		const { frames, socket } = await openSocket(session.cookie);
		await script(session.userId, [ask("note", "gitlab", "https://gitlab.com"), "Fill in the form."]);
		socket.send(JSON.stringify({ type: "send", id: "ask-taken", text: "save my gitlab token" }));
		const [setup] = await until(() => setupsIn(frames).find((list) => list.length === 1));
		const taken = await save(setup?.id ?? "", "github");
		expect(taken.status).toBe(409);
		const read = await SELF.fetch(`${ORIGIN}/api/vault/setups/${setup?.id}`, {
			headers: { Cookie: session.cookie },
		});
		expect(read.status).toBe(200);
		socket.close();
	});

	it("answers a setup asked from Telegram with a link and no form, and follows up on Telegram", async () => {
		const { frames, socket } = await openSocket(session.cookie);
		await script(session.userId, [
			ask("note", "gitlab", "https://gitlab.com"),
			"Open the link.",
			"Stored, thanks.",
		]);
		await say("save my gitlab token");
		await until(() => telegram.sent().includes("Open the link."));
		const request = await lastRequest();
		const id = /\/vault\?setup=([A-Za-z0-9-]+)/.exec(request)?.[1];
		expect(id).toBeDefined();
		expect(setupsIn(frames).every((list) => list.length === 0)).toBe(true);

		const read = await SELF.fetch(`${ORIGIN}/api/vault/setups/${id}`, {
			headers: { Cookie: session.cookie },
		});
		expect(await read.json()).toMatchObject({ kind: "note", name: "gitlab", origin: "https://gitlab.com" });
		expect((await save(id ?? "")).status).toBe(201);
		await until(() => telegram.sent().includes("Stored, thanks."));
		expect(leaks(telegram.calls.map((call) => JSON.stringify(call.body)).join("\n"), GITLAB_TOKEN)).toEqual(
			[],
		);
		socket.close();
	});

	it("tells the model when the owner dismisses a setup", async () => {
		const { frames, socket } = await openSocket(session.cookie);
		await script(session.userId, [
			ask("login", "gitlab", "https://gitlab.com"),
			"Fill in the form.",
			"Okay.",
		]);
		socket.send(JSON.stringify({ type: "send", id: "ask-dismiss", text: "save my gitlab login" }));
		const [setup] = await until(() => setupsIn(frames).find((list) => list.length === 1));
		const dismissed = await post(`/api/vault/setups/${setup?.id}/dismiss`, {}, { Cookie: session.cookie });
		expect(dismissed.status).toBe(204);
		await until(() => frames.some((frame) => frame.includes("Okay.")));
		expect(await lastRequest()).toContain("The owner dismissed the request to store {{vault:gitlab}}.");
		expect(setupsIn(frames).at(-1)).toEqual([]);
		socket.close();
	});
});
