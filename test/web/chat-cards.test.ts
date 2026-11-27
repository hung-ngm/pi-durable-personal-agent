import { BrowserCardView } from "@web/browser/card";
import { viewer } from "@web/browser/live-view";
import { Approval } from "@web/chat/approval";
import { Thread } from "@web/chat/thread";
import { VaultForm } from "@web/vault/form";
import { VaultSetupCard } from "@web/vault/setup-card";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

const text = (html: string) => html.replace(/<[^>]*>/g, "|").replace(/\|+/g, "|");

describe("chat cards", () => {
	it("shows an approval with long arguments, its expiry, and Deny then Approve", () => {
		const expiresAt = Date.UTC(2026, 10, 28, 15, 30);
		const long = JSON.stringify({ to: "owner@example.com", body: "x".repeat(2000) });
		const html = renderToStaticMarkup(
			createElement(Approval, { approval: { id: "a1", tool: "send_email", arguments: long, expiresAt } }),
		);
		expect(html).toMatch(
			/<section[^>]*aria-label="Approval request"[^>]*data-slot="item"|<section[^>]*data-slot="item"[^>]*aria-label="Approval request"/,
		);
		expect(html).toContain("Approve <strong>send_email</strong>?");
		expect(html).toContain(`${"x".repeat(2000)}`);
		expect(html).toMatch(/<pre[^>]*overflow-auto/);
		expect(text(html)).toContain(`Expires at ${new Date(expiresAt).toLocaleTimeString()}.`);
		const actions = html.slice(html.indexOf('data-slot="item-actions"'));
		expect(text(actions)).toMatch(/\|Deny\|Approve\|/);
	});

	it("warns that the agent cannot use a secret with no origins", () => {
		const html = renderToStaticMarkup(createElement(VaultForm, { onSaved: () => undefined }));
		expect(text(html)).toContain("|No origins: the agent cannot use this secret anywhere.|");
		expect(html).toContain('data-slot="toggle-group"');
		expect(text(html)).toContain("|Login|Card|Note|");
		expect(html).toMatch(/aria-pressed="true"[^>]*>Login</);
		expect(text(html)).toContain("|Username|");
		expect(html).not.toContain("Dismiss");
	});

	it("wraps a setup request in a card with the kind fixed and its origin allowed", () => {
		const html = renderToStaticMarkup(
			createElement(VaultSetupCard, {
				setup: { id: "s1", kind: "login", name: "github", label: "GitHub", origin: "https://github.com" },
			}),
		);
		expect(html).toContain('data-slot="card"');
		expect(text(html)).toContain("|The agent asks for a login|GitHub|");
		expect(html).not.toContain('data-slot="toggle-group"');
		expect(html).toMatch(/value="github"/);
		expect(text(html)).toContain("|Saving lets the agent use this secret only on: https://github.com|");
		expect(text(html)).toMatch(/\|Save\|Dismiss\|/);
	});

	it("heads a browser card with a running line, then a pending one while it waits", () => {
		const card = {
			id: "t1",
			title: "Open example.com",
			domains: ["example.com"],
			startedAt: Date.now() - 65_000,
			state: "working" as const,
			browser: true,
		};
		const working = renderToStaticMarkup(createElement(BrowserCardView, { card }));
		expect(working).toContain('aria-label="Browser task Open example.com"');
		expect(working).toMatch(/data-slot="trace-line" data-status="running"/);
		expect(text(working)).toMatch(/\|Working on example\.com · \d+:\d\d\|/);
		expect(text(working)).toMatch(/\|Take over\|Watch\|Stop\|/);
		expect(working.match(/data-slot="button-group"/g)).toHaveLength(4);

		const waiting = renderToStaticMarkup(
			createElement(BrowserCardView, { card: { ...card, state: "waiting" as const } }),
		);
		expect(waiting).toMatch(/data-slot="trace-line" data-status="pending"/);
		expect(text(waiting)).toContain("|Waiting for you|");
	});

	it("lifts the viewport's containment while a browser view is full screen", () => {
		const card = {
			id: "t1",
			title: "Open example.com",
			domains: [],
			startedAt: Date.now(),
			state: "working" as const,
			browser: true,
		};
		const thread = () =>
			renderToStaticMarkup(
				createElement(Thread, { view: undefined, waiting: [], cards: [card], approvals: [], setups: [] }),
			);
		expect(thread()).not.toContain('data-browser-full="');
		viewer.set({ kind: "lost", why: "Gone", taskId: "t1", mode: "watch", full: true });
		try {
			const html = thread();
			expect(html).toMatch(/data-slot="message-scroller-viewport"[^>]*data-browser-full="true"/);
			expect(html).toContain("fixed inset-0 z-50");
			expect(text(html)).toContain("|Exit full screen|");
		} finally {
			viewer.set({ kind: "closed" });
		}
	});
});
