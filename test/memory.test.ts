import { runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Memory } from "../src/agent/memory/memory";
import {
	fakeTelegram,
	linkTelegram,
	ORIGIN,
	type Session,
	script,
	signIn,
	until,
	update,
	webhook,
} from "./helpers";
import type { UserAgent } from "./worker";

const OWNER_TG = 5151;

let telegram: ReturnType<typeof fakeTelegram>;
let session: Session;

beforeAll(async () => {
	telegram = fakeTelegram();
	session = await signIn();
	await linkTelegram(session, OWNER_TG);
});

afterAll(() => telegram.restore());

const owner = () => env.USER_AGENT.getByName(session.userId);

async function memory(): Promise<Memory> {
	const response = await SELF.fetch(`${ORIGIN}/api/memory`, { headers: { Cookie: session.cookie } });
	return (await response.json()) as Memory;
}

function decide(id: string, accept: boolean): Promise<Response> {
	return SELF.fetch(`${ORIGIN}/api/memory/proposals/${id}`, {
		method: "POST",
		headers: { Cookie: session.cookie, Origin: ORIGIN, "Content-Type": "application/json" },
		body: JSON.stringify({ accept }),
	});
}

async function turn(text: string, ...steps: Parameters<typeof script>[1]): Promise<void> {
	await script(session.userId, steps);
	const last = steps.at(-1);
	await webhook(update(OWNER_TG, { text }));
	await until(() => telegram.sent().includes(last as string));
}

async function memorySeen(): Promise<string | undefined> {
	const messages = JSON.parse(await lastRequest()) as { role: string; sections?: Record<string, string> }[];
	return messages.findLast((message) => message.sections?.memory !== undefined)?.sections?.memory;
}

const lastRequest = () => runInDurableObject(owner(), (instance: UserAgent) => instance.lastRequest());

const propose = (change: Record<string, string>) => ({
	tool: "propose_memory_change",
	args: { change, reason: "The owner said so." },
});

describe("memory", () => {
	it("shows an accepted profile to the model on every turn and changes nothing for a rejected proposal", async () => {
		await turn(
			"I drink tea",
			propose({ kind: "set_profile", text: "Drinks tea, never coffee." }),
			"Noted tea.",
		);
		const [tea] = (await memory()).proposals;
		expect((await decide(tea?.id ?? "", true)).status).toBe(200);

		await turn("Actually coffee", propose({ kind: "set_profile", text: "Drinks coffee." }), "Noted coffee.");
		const [coffee] = (await memory()).proposals;
		expect((await decide(coffee?.id ?? "", false)).status).toBe(200);
		expect((await decide(coffee?.id ?? "", true)).status).toBe(404);

		const stored = await memory();
		expect(stored.profile).toBe("Drinks tea, never coffee.");
		expect(stored.proposals).toEqual([]);

		await turn("hello", "hello back");
		expect(await memorySeen()).toContain("Profile:\nDrinks tea, never coffee.\n");
	});

	it("refuses the 101st workstream", async () => {
		await runInDurableObject(owner(), (_instance, state) => {
			for (let i = 0; i < 99; i++)
				state.storage.sql.exec(
					"INSERT INTO workstreams (id, title, notes, updated_at) VALUES (?, ?, '', 0)",
					`seed-${i}`,
					`Seed ${i}`,
				);
		});
		await turn(
			"track two things",
			propose({ kind: "add_workstream", title: "Move house", notes: "Find a flat." }),
			propose({ kind: "add_workstream", title: "Learn Rust", notes: "Read the book." }),
			"Proposed both.",
		);
		const proposals = (await memory()).proposals;
		expect(proposals).toHaveLength(2);
		expect((await decide(proposals[0]?.id ?? "", true)).status).toBe(200);
		expect((await decide(proposals[1]?.id ?? "", true)).status).toBe(409);
		expect((await memory()).workstreams).toHaveLength(100);

		await turn("one more", propose({ kind: "add_workstream", title: "Third", notes: "" }), "Could not.");
		expect(await lastRequest()).toContain("already has 100 workstreams");
		expect((await memory()).proposals.map((p) => p.change)).toEqual([
			{ kind: "add_workstream", title: "Learn Rust", notes: "Read the book." },
		]);
	});
});
