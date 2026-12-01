import { describe, expect, it } from "vitest";
import { auditPage, effects } from "../../src/agent/core/effects";
import { withDb } from "../support/agent";

describe("effects.run", () => {
	it("leaves a live effect alone when a second caller arrives with its key", async () => {
		await withDb("effects-concurrency", async (db) => {
			const run = effects(
				db,
				() => 1,
				(text) => text,
			);
			const intent = { key: "send:1", action: "telegram_send", detail: "message" };
			let release = () => {};
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const first = run.run(
				intent,
				() => gate.then(() => "done"),
				() => ({ status: "succeeded", outcome: null }),
			);
			const second = await run.run(
				intent,
				async () => "again",
				() => ({ status: "succeeded", outcome: null }),
			);
			release();

			expect(second).toEqual({ ran: false, status: "started" });
			expect(await first).toEqual({ ran: true, value: "done" });
			expect((await auditPage(db, undefined, 100)).rows.find((row) => row.key === "send:1")?.status).toBe(
				"succeeded",
			);
		});
	});
});
