import { parseRoute } from "@web/lib/router";
import { Header } from "@web/shell/header";
import { CodeStep, EmailStep } from "@web/sign-in/page";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

const noop = () => undefined;

describe("routes", () => {
	it("maps each page path to its page", () => {
		expect(parseRoute("/")).toEqual({ page: "chat" });
		expect(parseRoute("/memory")).toEqual({ page: "memory" });
		expect(parseRoute("/activity")).toEqual({ page: "activity" });
		expect(parseRoute("/vault")).toEqual({ page: "vault", setupId: null });
		expect(parseRoute("/settings?error=access_denied")).toEqual({ page: "settings" });
	});

	it("keeps the setup id of a vault setup link", () => {
		expect(parseRoute("/vault?setup=abc")).toEqual({ page: "vault", setupId: "abc" });
	});

	it("shows the chat for an unknown path", () => {
		expect(parseRoute("/nope/deeper?setup=abc")).toEqual({ page: "chat" });
	});
});

describe("header", () => {
	it("marks only the current page and shows the socket state", () => {
		const html = renderToStaticMarkup(createElement(Header, { page: "memory", status: "offline" }));
		const links = [...html.matchAll(/<a [^>]*>[^<]*<\/a>/g)].map(([tag]) => tag);
		expect(links.map((tag) => tag.replace(/<[^>]*>/g, ""))).toEqual([
			"Chat",
			"Memory",
			"Activity",
			"Vault",
			"Settings",
		]);
		const current = links.filter((tag) => tag.includes('aria-current="page"'));
		expect(current).toHaveLength(1);
		expect(current[0]).toContain('href="/memory"');
		expect(links.every((tag) => tag.includes('role="link"'))).toBe(true);
		expect(html).toContain(">Agent</h1>");
		expect(html).toContain("Offline, retrying");
	});
});

describe("sign-in", () => {
	it("asks for the email first", () => {
		const html = renderToStaticMarkup(createElement(EmailStep, { email: "", onEmail: noop, onSent: noop }));
		expect(html).toContain("Sign in with your email. We send you a code.");
		expect(html).toContain('type="email"');
		expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*>Send code<\/button>/);
	});

	it("then asks for the six-digit code", () => {
		const html = renderToStaticMarkup(
			createElement(CodeStep, { email: "owner@example.com", onSignedIn: noop, onBack: noop }),
		);
		expect(html).toContain("If owner@example.com is the owner&#x27;s address, a 6-digit code is on its way.");
		expect(html).toMatch(/<input[^>]*autocomplete="one-time-code"/i);
		expect(html).toMatch(/<input[^>]*maxlength="6"/i);
		expect(html.match(/data-slot="input-otp-slot"/g)).toHaveLength(6);
		expect(html).toMatch(/<button[^>]*>Sign in<\/button>/);
		expect(html).not.toContain("Send code");
	});
});
