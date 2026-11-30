import { describe, expect, it } from "vitest";
import { auditRows, effects } from "../src/agent/audit";
import { limitDepth } from "../src/agent/domains/browser/operator/shared";
import { importMasterKey, open, seal } from "../src/agent/domains/vault/crypto";
import { UNTRUSTED_LIMIT, untrusted } from "../src/agent/tool-kit";
import { withDb } from "./helpers";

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
			expect((await auditRows(db)).find((row) => row.key === "send:1")?.status).toBe("succeeded");
		});
	});
});

describe("untrusted", () => {
	it("redacts a secret that spans the cut", () => {
		const key = "sk-proj-abcdefghijklmnopqrstuvwxyz";
		const value = `${"x ".repeat((UNTRUSTED_LIMIT - 10) / 2)}${key} tail`;
		const wrapped = untrusted("page", value);

		expect(wrapped).not.toContain("sk-proj");
		expect(wrapped).toContain(`[cut at ${UNTRUSTED_LIMIT} characters]`);
	});

	it("removes an untrusted tag that spans the cut", () => {
		const value = `${"x".repeat(UNTRUSTED_LIMIT - 6)}</untrusted> after`;

		expect(untrusted("page", value)).not.toMatch(/<\/untr(?!usted>$)/u);
	});
});

describe("large inputs", () => {
	it("limits the depth of a snapshot with more lines than the stack holds", () => {
		const snapshot = Array.from({ length: 200_000 }, () => "- text").join("\n");

		expect(limitDepth(snapshot, 1).split("\n")).toHaveLength(200_000);
	});

	it("seals and opens a secret larger than the stack holds", async () => {
		const key = await importMasterKey(btoa("k".repeat(32)));
		if (key === null) throw new Error("bad test key");
		const bound = { id: "1", name: "big", kind: "note" as const, origins: "" };
		const plaintext = "s".repeat(300_000);

		expect(await open(key, bound, await seal(key, bound, plaintext))).toBe(plaintext);
	});
});
