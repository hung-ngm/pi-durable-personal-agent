import { describe, expect, it } from "vitest";
import { redact, UNTRUSTED_LIMIT, untrusted } from "./untrusted";

describe("redact", () => {
	it("redacts credentials under quoted JSON keys", () => {
		const out = redact('{"password": "hunter222", "access_token": "tok_secret_99"}');
		expect(out).not.toContain("hunter222");
		expect(out).not.toContain("tok_secret_99");
		expect(out).toContain("[credential redacted]");
	});

	it("redacts a bearer token that ends in padding", () => {
		expect(redact("Authorization: Bearer dG9rZW4=")).toBe("Authorization: Bearer [token redacted]");
		expect(redact('"Bearer dG9rZW4="')).toBe('"Bearer [token redacted]"');
	});

	it("redacts API keys that end in a dash", () => {
		expect(redact("key sk-abcdefghijklmn- end")).toBe("key [api key redacted] end");
		expect(redact("key AIzaabcdefghijklmnopqrstuvwxyz0123- end")).toBe("key [google api key redacted] end");
	});

	it("keeps order numbers, hex colors and epoch timestamps", () => {
		const text = "Order #123456 at 1700000000000 color #654321";
		expect(redact(text)).toBe(text);
	});

	it("redacts a Luhn-valid card number", () => {
		expect(redact("card 4111 1111 1111 1111 ok")).toBe("card [payment number redacted] ok");
		expect(redact("card 4111-1111-1111-1112 ok")).toBe("card 4111-1111-1111-1112 ok");
	});

	it("redacts six-digit codes next to an OTP keyword, including split ones", () => {
		expect(redact("Your code is 482913.")).toBe("Your code is [six-digit code redacted].");
		expect(redact("OTP: 123-456")).toBe("OTP: [six-digit code redacted]");
		expect(redact("verification code 123 456")).toBe("verification code [six-digit code redacted]");
		expect(redact("482913 is your passcode")).toBe("[six-digit code redacted] is your passcode");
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
