import { describe, expect, it } from "vitest";
import { hidePreviewTokens } from "./ports";

const TOKEN = "0123456789abcdef0123456789abcdef01234567";
const OTHER = "fedcba9876543210fedcba9876543210fedcba98";
const DOMAIN = "preview.test";

describe("hidePreviewTokens", () => {
	it("replaces one 40-hex token and keeps the scheme and path", () => {
		expect(hidePreviewTokens(`https://${TOKEN}.${DOMAIN}/path?q=1`, DOMAIN)).toBe(
			`https://<link>.${DOMAIN}/path?q=1`,
		);
	});

	it("replaces both tokens", () => {
		expect(hidePreviewTokens(`${TOKEN}.${DOMAIN}/a ${OTHER}.${DOMAIN}/b`, DOMAIN)).toBe(
			`<link>.${DOMAIN}/a <link>.${DOMAIN}/b`,
		);
	});

	it("leaves a 39-hex label, a 41-hex label and an uppercase 40-hex label", () => {
		const text = `${TOKEN.slice(1)}.${DOMAIN} ${TOKEN}a.${DOMAIN} ${TOKEN.toUpperCase()}.${DOMAIN}`;
		expect(hidePreviewTokens(text, DOMAIN)).toBe(text);
	});

	it("leaves a token before a different domain", () => {
		const text = `https://${TOKEN}.other.test/path`;
		expect(hidePreviewTokens(text, DOMAIN)).toBe(text);
	});

	it("does not treat a dot in the domain as any character", () => {
		const text = `https://${TOKEN}.previewXtest/path`;
		expect(hidePreviewTokens(text, DOMAIN)).toBe(text);
	});

	it("returns the text when the domain is null or empty", () => {
		const text = `https://${TOKEN}.${DOMAIN}/`;
		expect(hidePreviewTokens(text, null)).toBe(text);
		expect(hidePreviewTokens(text, "")).toBe(text);
	});
});
