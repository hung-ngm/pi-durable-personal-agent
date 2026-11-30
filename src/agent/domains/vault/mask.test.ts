import { describe, expect, it } from "vitest";
import { maskHook } from "./hooks";
import { compileMask } from "./mask";

const PASSWORD = "correct-horse-battery";

describe("mask", () => {
	it("replaces the value and its JSON, URL, hex and base64 forms with the handle", () => {
		const value = "p@ss word/+?";
		const mask = compileMask([{ name: "github", values: [value] }]);
		const hex = [...new TextEncoder().encode(value)]
			.map((byte) => byte.toString(16).padStart(2, "0"))
			.join("");
		for (const form of [
			value,
			JSON.stringify(value).slice(1, -1),
			encodeURIComponent(value),
			hex,
			hex.toUpperCase(),
			hex.replace(/[a-f]/, (letter) => letter.toUpperCase()),
			btoa(value),
			btoa(value).replaceAll("+", "-").replaceAll("/", "_"),
		])
			expect(mask(`before ${form} after`)).toBe("before {{vault:github}} after");
		expect(mask("nothing here")).toBe("nothing here");
	});

	it("masks padded base64 and a base64 value at the start of a longer encoding", () => {
		const padded = compileMask([{ name: "github", values: ["twenty-byte-password"] }]);
		expect(padded(`token ${btoa("twenty-byte-password")} end`)).toBe("token {{vault:github}} end");
		const mask = compileMask([{ name: "github", values: [PASSWORD] }]);
		expect(mask(`blob ${btoa(`${PASSWORD}tail`)}`)).toMatch(/^blob \{\{vault:github\}\}[A-Za-z0-9+/=]+$/);
	});

	it("masks a card number grouped with spaces, dashes or plus signs", () => {
		const mask = compileMask([
			{ name: "visa", values: ["4111111111111111"], card: { number: "4111111111111111" } },
		]);
		for (const form of [
			"4111111111111111",
			"4111 1111 1111 1111",
			"4111-1111-1111-1111",
			"4111+1111+1111+1111",
		])
			expect(mask(`card ${form} ok`)).toBe("card {{vault:visa}} ok");
		expect(mask("order 4111 ships")).toBe("order 4111 ships");
	});

	it("masks a value used as an object key in structured output", () => {
		const mask = compileMask([{ name: "github", values: [PASSWORD] }]);
		const handlers = maskHook(mask).handlers as {
			afterTool: (call: unknown, result: unknown) => unknown;
		};
		const masked = handlers.afterTool({}, { structuredOutput: { [PASSWORD]: "x" } });
		expect(masked).toEqual({ structuredOutput: { "{{vault:github}}": "x" } });
	});

	it("masks 1 MB of tool output with 50 secrets in under 50 ms", () => {
		const secrets = Array.from({ length: 50 }, (_, index) => ({
			name: `s${index}`,
			values: [`secret-value-${index}-${"x".repeat(index)}`],
		}));
		const mask = compileMask(secrets);
		const text = `${"lorem ipsum dolor sit amet ".repeat(40_000)}secret-value-7-xxxxxxx`;
		const started = performance.now();
		const masked = mask(text);
		const elapsed = performance.now() - started;
		expect(masked.endsWith("{{vault:s7}}")).toBe(true);
		expect(elapsed).toBeLessThan(50);
	});
});
