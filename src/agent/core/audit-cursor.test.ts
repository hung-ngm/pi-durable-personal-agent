import { describe, expect, it } from "vitest";
import { toBase64Url } from "#lib/encoding";
import { type AuditCursor, auditCursor, parseAuditCursor } from "./effects";

const encoded = (value: unknown) => toBase64Url(new TextEncoder().encode(JSON.stringify(value)));

describe("audit cursor", () => {
	it("round-trips cursors whose JSON length mod 3 is 0, 1, and 2", () => {
		const cursors: AuditCursor[] = [
			{ startedAt: 1, key: "a" },
			{ startedAt: 1, key: "ab" },
			{ startedAt: 1, key: "abc" },
		];
		expect(auditCursor({ startedAt: 1, key: "a" })).toBe(
			toBase64Url(new TextEncoder().encode('{"startedAt":1,"key":"a"}')),
		);
		expect(
			cursors
				.map(
					(cursor) =>
						new TextEncoder().encode(JSON.stringify({ startedAt: cursor.startedAt, key: cursor.key }))
							.length % 3,
				)
				.sort(),
		).toEqual([0, 1, 2]);
		for (const cursor of cursors) expect(parseAuditCursor(auditCursor(cursor))).toEqual(cursor);
	});

	it("rejects anything that is not the cursor object", () => {
		expect(parseAuditCursor("garbage")).toBeUndefined();
		expect(parseAuditCursor("%%%%")).toBeUndefined();
		expect(parseAuditCursor(encoded([{ startedAt: 1, key: "a" }]))).toBeUndefined();
		expect(parseAuditCursor(encoded({ startedAt: 1.5, key: "a" }))).toBeUndefined();
		expect(parseAuditCursor(encoded({ startedAt: 1, key: "" }))).toBeUndefined();
		expect(parseAuditCursor(encoded({ key: "a" }))).toBeUndefined();
		expect(parseAuditCursor(encoded({ startedAt: 1, key: "a", extra: 1 }))).toBeUndefined();
	});
});
