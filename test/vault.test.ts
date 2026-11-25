import { runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AddVaultItem } from "../src/agent/vault/types";
import { fakeTelegram, linkTelegram, type Session, script, signIn, until, update, webhook } from "./helpers";
import type { UserAgent } from "./worker";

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

async function storedText(userId: string): Promise<string> {
	return runInDurableObject(env.USER_AGENT.getByName(userId), (_instance, state) => {
		const decoder = new TextDecoder();
		const tables = state.storage.sql
			.exec<{ name: string }>(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND name <> 'vault_items'",
			)
			.toArray();
		return tables
			.flatMap(({ name }) => state.storage.sql.exec(`SELECT * FROM "${name}"`).toArray())
			.map((row) =>
				Object.values(row)
					.map((value) => (value instanceof ArrayBuffer ? decoder.decode(value) : String(value)))
					.join("\t"),
			)
			.join("\n");
	});
}

async function openSocket(cookie: string): Promise<{ frames: string[]; socket: WebSocket }> {
	const response = await SELF.fetch("https://agent.test/api/chat", {
		headers: { Upgrade: "websocket", Cookie: cookie },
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
