import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Message } from "@earendil-works/pi-ai";
import { afterEach, beforeEach } from "vitest";
import type { BrowserCard, ServerFrame } from "../../shared/contracts";
import { saveImage } from "../../src/agent/domains/browser/images";
import { listTasks } from "../../src/agent/domains/browser/tasks";
import type { AddVaultItem } from "../../src/agent/domains/vault/types";
import {
	ACT_SCRIPT,
	FILL_SCRIPT,
	IMAGE_SCRIPT,
	MASK_ADD_SCRIPT,
	MASK_REMOVE_SCRIPT,
	PROBE_SCRIPT,
	SNAPSHOT_SCRIPT,
} from "../../src/integrations/kernel-scripts";
import type { ScriptStep, ToolCall } from "../worker";
import { modelRequests, script, withDb } from "./agent";
import { ORIGIN, type Session, signIn } from "./auth";
import { fakeKernel } from "./kernel";
import { fakeTelegram, linkTelegram, update, webhook } from "./telegram";
import { until } from "./wait";

export const OWNER_TG = 7171;

export const OPERATOR_TOOLS = [
	"manage_browsers",
	"playwright_execute",
	"browser_snapshot",
	"browser_act",
	"computer_action",
	"vault_list",
	"fill_from_vault",
	"capture_browser_image",
	"request_approval",
	"complete_browser_task",
];

export let telegram: ReturnType<typeof fakeTelegram>;
export let kernel: ReturnType<typeof fakeKernel>;
export let session: Session;
let sockets: WebSocket[] = [];

beforeEach(async () => {
	telegram = fakeTelegram();
	kernel = fakeKernel();
	session = await signIn();
	await linkTelegram(session, OWNER_TG);
});

afterEach(async () => {
	for (const socket of sockets) socket.close();
	sockets = [];
	kernel.restore();
	telegram.restore();
	await env.DB.batch([env.DB.prepare("DELETE FROM telegram_links"), env.DB.prepare('DELETE FROM "user"')]);
});

export const owner = () => env.USER_AGENT.getByName(session.userId);
export const say = (text: string) => webhook(update(OWNER_TG, { text }));
export const tasks = () => withDb(session.userId, (db) => listTasks(db, 20));

export const ASSIGNMENT =
	"Task: Read the example.com title\n\nOpen https://example.com and report its title.";
export const delegate = (message = ASSIGNMENT, taskId?: string): ScriptStep => ({
	tool: "run_browser",
	args: taskId === undefined ? { message } : { message, taskId },
});
export const create = (args: Record<string, string | boolean> = {}): ScriptStep => ({
	tool: "manage_browsers",
	args: { action: "create", start_url: "https://example.com", ...args },
});
export const execute = (session_id: string, code = "return await page.title();"): ScriptStep => ({
	tool: "playwright_execute",
	args: { session_id, code },
});
export const complete = (status: "success" | "failure", message: string): ScriptStep => ({
	tool: "complete_browser_task",
	args: { status, message, images: [] },
});

export const text = (message: Message) =>
	message.role === "toolResult" || message.role === "assistant" || message.role === "user"
		? typeof message.content === "string"
			? message.content
			: message.content.map((part) => ("text" in part ? part.text : "")).join("")
		: "";

export const isWorker = (request: Message[]) =>
	request.some((message) => message.role === "user" && text(message).startsWith("Task:"));

export async function toolResults(name: string): Promise<string[]> {
	const requests = await modelRequests(session.userId);
	const seen = new Map<string, string>();
	for (const request of requests)
		for (const message of request)
			if (message.role === "toolResult" && message.toolName === name)
				seen.set(message.toolCallId, text(message));
	return [...seen.values()];
}

export async function chatSocket() {
	const response = await SELF.fetch(`${ORIGIN}/api/chat`, {
		headers: { Upgrade: "websocket", Cookie: session.cookie, Origin: ORIGIN },
	});
	const socket = response.webSocket;
	if (socket === null) throw new Error(`No socket: ${response.status}`);
	const raw: string[] = [];
	const cards: BrowserCard[][] = [];
	socket.addEventListener("message", (event) => {
		raw.push(event.data as string);
		const frame = JSON.parse(event.data as string) as ServerFrame;
		if (frame.type === "state") cards.push(frame.cards);
	});
	socket.accept();
	sockets.push(socket);
	return { raw, cards, latest: () => cards.at(-1) };
}

type Buttons = { inline_keyboard: { callback_data: string }[][] };

export async function approvalCard() {
	return until(() => {
		const call = telegram.calls.find(
			(candidate) => candidate.method === "sendMessage" && candidate.body.reply_markup !== undefined,
		);
		if (call === undefined) return undefined;
		const [approve, deny] = (call.body.reply_markup as Buttons).inline_keyboard[0] ?? [];
		return { text: call.body.text as string, approve: approve?.callback_data, deny: deny?.callback_data };
	});
}

const SCRIPT_BODIES = {
	snapshot: SNAPSHOT_SCRIPT,
	act: ACT_SCRIPT,
	probe: PROBE_SCRIPT,
	fill: FILL_SCRIPT,
	image: IMAGE_SCRIPT,
	maskAdd: MASK_ADD_SCRIPT,
	maskRemove: MASK_REMOVE_SCRIPT,
};

export function scriptCall(code: string) {
	const name = Object.entries(SCRIPT_BODIES).find(([, body]) => code.includes(body))?.[0];
	const input = JSON.parse(/const input = (.*);\n/.exec(code)?.[1] ?? "null") as Record<string, unknown>;
	return { name, input };
}

export const PAGE = [
	"- generic [ref=e1]:",
	'  - heading "Example Domain" [level=1] [ref=e2]',
	'  - textbox "Search" [ref=e3]',
	'  - button "Search" [ref=e4]',
	"  - paragraph [ref=e5]: Some text",
].join("\n");

export const snapshotResult = (snapshot = PAGE) => ({
	value: { title: "Example Domain", snapshot },
	url: "https://example.com/",
});

export async function toolMessages(name: string) {
	const requests = await modelRequests(session.userId);
	const seen = new Map<string, Message & { role: "toolResult" }>();
	for (const request of requests)
		for (const message of request)
			if (message.role === "toolResult" && message.toolName === name) seen.set(message.toolCallId, message);
	return [...seen.values()];
}

export async function runWorker(steps: ScriptStep[], reply: string) {
	await script(session.userId, [
		delegate(),
		create(),
		...steps,
		complete("success", "Done."),
		"Finished.",
		reply,
	]);
	await say("go");
	await until(() => telegram.sent().includes(reply));
}

export const LOGIN_PASSWORD = "s3cret pa$$/word+?";
export const LOGIN_URL = "https://github.com/login";
export const GITHUB_LOGIN: AddVaultItem = {
	name: "github",
	label: "GitHub",
	origins: ["https://github.com"],
	payload: { kind: "login", username: "octo", password: LOGIN_PASSWORD },
};
export const fillFromVault = (handle = "{{vault:github}}"): ToolCall => ({
	tool: "fill_from_vault",
	args: { session_id: "kb1", handle },
});
export const screenshot: ScriptStep = {
	tool: "computer_action",
	args: { session_id: "kb1", actions: [{ type: "screenshot" }] },
};

export function kernelSequence(): string[] {
	return kernel.calls.flatMap((call) => {
		const parts = call.url.pathname.split("/").filter(Boolean);
		const body = call.json as { code?: string } | undefined;
		if (parts[2] === "playwright") return [scriptCall(body?.code ?? "").name ?? "code"];
		if (parts[2] === "computer") return [parts.slice(3).join("/")];
		return [];
	});
}

export const IMAGE = "$last:i[0-9a-f]{32}";
export const capture = (args: Record<string, string>): ScriptStep => ({
	tool: "capture_browser_image",
	args: { session_id: "kb1", ...args },
});

export async function seedImages(count: number): Promise<string[]> {
	const ids = Array.from({ length: count }, (_, index) => `i${String(index).padStart(32, "a")}`);
	await withDb(session.userId, async (db) => {
		await db.run(
			"INSERT INTO browser_tasks (id, conversation_id, title, status, started_at) VALUES ('bseed', 'c', 'Seed', 'success', 0)",
		);
		for (const [index, id] of ids.entries())
			await saveImage(
				db,
				env.FILES,
				{ id, taskId: "bseed", label: `Photo ${index + 1}`, source: "viewport", mediaType: "image/png" },
				new Uint8Array([index]),
				index,
			);
	});
	return ids;
}
