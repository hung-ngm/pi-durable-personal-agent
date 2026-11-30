import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Message } from "@earendil-works/pi-ai";
import { type Db, openDb } from "../../src/agent/core/db";
import type { ScriptStep, UserAgent } from "../worker";

export async function script(userId: string, responses: ScriptStep[]): Promise<void> {
	await runInDurableObject(env.USER_AGENT.getByName(userId), (instance: UserAgent) =>
		instance.script(responses),
	);
}

export type ModelView = { sections: Record<string, string>; tools: string[] };

export function modelView(messages: readonly Message[]): ModelView {
	const sections: Record<string, string> = {};
	const tools = new Set<string>();
	for (const message of messages) {
		if (message.role !== "system") continue;
		for (const [key, value] of Object.entries(message.sections ?? {})) {
			if (value === null) delete sections[key];
			else sections[key] = value;
		}
		for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
		for (const tool of message.toolsAdded ?? []) tools.add(tool.name);
	}
	return { sections, tools: [...tools] };
}

export async function lastModelView(userId: string): Promise<ModelView> {
	const messages = await runInDurableObject(env.USER_AGENT.getByName(userId), (instance: UserAgent) =>
		instance.lastRequest(),
	);
	return modelView(JSON.parse(messages) as Message[]);
}

export function withDb<T>(userId: string, use: (db: Db) => Promise<T>): Promise<T> {
	return runInDurableObject(env.USER_AGENT.getByName(userId), async (_instance, state) =>
		use(await openDb(state.storage)),
	);
}

export type ToolResult = { name: string; text: string; isError: boolean };

export async function lastToolResults(userId: string): Promise<ToolResult[]> {
	const messages = await runInDurableObject(env.USER_AGENT.getByName(userId), (instance: UserAgent) =>
		instance.lastRequest(),
	);
	return (JSON.parse(messages) as Message[]).flatMap((message) =>
		message.role === "toolResult"
			? [
					{
						name: message.toolName,
						text: message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
						isError: message.isError,
					},
				]
			: [],
	);
}

export async function storedText(userId: string): Promise<string> {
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

export async function modelRequests(userId: string): Promise<Message[][]> {
	const requests = await runInDurableObject(env.USER_AGENT.getByName(userId), (instance: UserAgent) =>
		instance.requests(),
	);
	return requests.map((request) => JSON.parse(request) as Message[]);
}
