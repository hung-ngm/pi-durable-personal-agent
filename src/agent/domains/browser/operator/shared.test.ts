import { describe, expect, it } from "vitest";
import { limitDepth } from "./shared";

describe("large inputs", () => {
	it("limits the depth of a snapshot with more lines than the stack holds", () => {
		const snapshot = Array.from({ length: 200_000 }, () => "- text").join("\n");

		expect(limitDepth(snapshot, 1).split("\n")).toHaveLength(200_000);
	});
});
