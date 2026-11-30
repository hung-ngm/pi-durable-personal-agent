import { expectTypeOf, it } from "vitest";

it("types JSON.parse as unknown, so outside data is parsed before use", () => {
	expectTypeOf(JSON.parse("{}")).toEqualTypeOf<unknown>();
});
