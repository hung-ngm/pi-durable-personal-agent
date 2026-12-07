import { describe, expect, it } from "vitest";
import { auditCursor, parseAuditCursor } from "./effects";

describe("audit cursor", () => {
	it("round-trips a key that holds dots, colons and a newline", () => {
		for (const cursor of [
			{ startedAt: 0, key: "a" },
			{ startedAt: 1_700_000_000_000, key: "tool:41" },
			{ startedAt: 7, key: "send:1.2\n3" },
		])
			expect(parseAuditCursor(auditCursor(cursor))).toEqual(cursor);
	});

	it("rejects text that is not a time, a dot and a key", () => {
		for (const text of ["", "garbage", "12", "12.", ".key", "-1.key", "1234567890123456.key"])
			expect(parseAuditCursor(text)).toBeUndefined();
	});
});
