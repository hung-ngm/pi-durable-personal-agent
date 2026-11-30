import { describe, expect, it } from "vitest";
import { canonicalOrigin, parseAddVaultItem } from "./parse";
import type { AddVaultItem } from "./types";

const PASSWORD = "correct-horse-battery";

const login = (name = "github", origins = ["https://github.com"]): AddVaultItem => ({
	name,
	label: "GitHub",
	origins,
	payload: { kind: "login", username: "octo", password: PASSWORD },
});

describe("parseAddVaultItem", () => {
	it("rejects a short secret and an inexact origin without repeating the value", () => {
		const short = parseAddVaultItem({ ...login(), payload: { kind: "note", value: "abc1234" } });
		expect(short).toEqual({ ok: false, error: "payload.value must be at least 8 characters." });
		for (const origin of ["http://github.com", "https://github.com/login", "https://*.github.com"])
			expect(parseAddVaultItem(login("github", [origin])).ok).toBe(false);
		const card = parseAddVaultItem({
			...login(),
			payload: {
				kind: "card",
				number: "4242 4242",
				holder: "O",
				expMonth: 1,
				expYear: 2030,
				code: "123",
				postalCode: "",
			},
		});
		expect(JSON.stringify(card)).not.toContain("4242");
	});

	it("lowercases the host and drops :443, and rejects trailing dots, bad labels and IP literals", () => {
		expect(canonicalOrigin("https://GitHub.com")).toBe("https://github.com");
		expect(canonicalOrigin("https://github.com:443")).toBe("https://github.com");
		expect(canonicalOrigin("https://github.com:8443/")).toBe("https://github.com:8443");
		for (const origin of [
			"https://github.com.",
			"https://.",
			"https://-",
			"https://-github.com",
			"https://127.0.0.1",
			"https://2130706433",
			"https://[::1]",
			"https://github.com/?",
			"https://github.com/#",
			"https://@github.com",
		])
			expect(canonicalOrigin(origin)).toBeNull();
	});

	it("canonicalizes and sorts origins", () => {
		const parsed = parseAddVaultItem(login("github", ["https://www.github.com/", "https://github.com"]));
		expect(parsed.ok && parsed.value.origins).toEqual(["https://github.com", "https://www.github.com"]);
	});
});
