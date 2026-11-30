import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, it } from "vitest";
import { script } from "../support/agent";
import { type Session, signIn } from "../support/auth";
import { fakeTelegram, linkTelegram } from "../support/telegram";
import { until } from "../support/wait";
import type { UserAgent } from "../worker";

let telegram: ReturnType<typeof fakeTelegram>;
let session: Session;

beforeAll(async () => {
	telegram = fakeTelegram();
	session = await signIn();
	await linkTelegram(session, 7373);
});

afterAll(() => telegram.restore());

it("starts and delivers 100 routines that fall due together", async () => {
	const owner = env.USER_AGENT.getByName(session.userId);
	await script(
		session.userId,
		Array.from({ length: 100 }, (_, i) => `run ${i}`),
	);
	const elapsed = await runInDurableObject(owner, async (instance: UserAgent, state) => {
		const due = instance.clock() - 1_000;
		for (let i = 0; i < 100; i++) {
			state.storage.sql.exec(
				"INSERT INTO routines (id, title, instruction, timing, missed, status, next_run_at, created_at) VALUES (?, ?, 'Say hi.', ?, 'skip', 'active', ?, ?)",
				`perf-${i}`,
				`Perf ${i}`,
				JSON.stringify({ kind: "interval", anchoredAt: due, everyMinutes: 60 }),
				due,
				due,
			);
		}
		const started = performance.now();
		await instance.alarm();
		return performance.now() - started;
	});
	console.log(`alarm() with 100 due routines: ${elapsed.toFixed(1)} ms wall`);
	await until(() => telegram.sent().filter((text) => text.startsWith("run ")).length === 100, 60_000);
}, 90_000);
