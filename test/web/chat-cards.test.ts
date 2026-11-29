import { BrowserCardView } from "@web/browser/card";
import { viewer } from "@web/browser/live-view";
import { nextOpen, reduce, type Viewer, type ViewerEvent } from "@web/browser/viewer";
import { Approval } from "@web/chat/approval";
import { Thread } from "@web/chat/thread";
import { VaultForm } from "@web/vault/form";
import { VaultSetupCard } from "@web/vault/setup-card";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { BrowserCard } from "../../shared/contracts";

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
		const working = renderToStaticMarkup(createElement(BrowserCardView, { card, onDone }));
		expect(working).toContain('aria-label="Browser task Open example.com"');
		expect(working).toMatch(/data-slot="trace-line" data-status="running"/);
		expect(text(working)).toMatch(/\|Working on example\.com · \d+:\d\d\|/);
		expect(text(working)).toMatch(/\|Take over\|Watch\|Stop\|/);
		expect(working.match(/data-slot="button-group"/g)).toHaveLength(4);

		const waiting = renderToStaticMarkup(
			createElement(BrowserCardView, { card: { ...card, state: "waiting" as const }, onDone }),
		);
		expect(waiting).toMatch(/data-slot="trace-line" data-status="pending"/);
		expect(text(waiting)).toContain("|Waiting for you|");
	});

	it("disables Take over and Watch until the task's browser opens", () => {
		const html = renderToStaticMarkup(
			createElement(BrowserCardView, {
				onDone,
				card: {
					id: "t1",
					title: "Plan",
					domains: [],
					startedAt: Date.now(),
					state: "working",
					browser: false,
				},
			}),
		);
		const button = (label: string) => html.match(new RegExp(`<button[^>]*>${label}</button>`))?.[0] ?? "";
		expect(button("Take over")).toMatch(/ disabled=""/);
		expect(button("Watch")).toMatch(/ disabled=""/);
		expect(button("Stop")).not.toMatch(/ disabled=""/);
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
			expect(html).toMatch(/data-slot="message-scroller-viewport"[^>]*has-data-browser-full:contain-none/);
			expect(html).toMatch(/data-browser-full="true"[^>]*fixed inset-0 z-50/);
			expect(text(html)).toContain("|Exit full screen|");
		} finally {
			viewer.set({ kind: "closed" });
		}
	});
});

const onDone = () => undefined;
const URL_A = "https://prod-iad-1.kernel.sh:8443/view?token=t";
const run = (...events: ViewerEvent[]): Viewer =>
	events.reduce<Viewer>((viewer, event) => reduce(viewer, event), { kind: "closed" });
const card = (id: string, state: BrowserCard["state"], browser = true): BrowserCard => ({
	id,
	title: id,
	state,
	domains: [],
	startedAt: 0,
	browser,
});

describe("viewer", () => {
	it("mints a read-only view for watch and drops a mint from an earlier open", () => {
		expect(run({ type: "open", taskId: "a", mode: "watch", seq: 1 })).toEqual({
			kind: "minting",
			seq: 1,
			taskId: "a",
			mode: "watch",
			full: false,
		});
		expect(
			run({ type: "open", taskId: "a", mode: "watch", seq: 1 }, { type: "minted", seq: 1, url: URL_A }),
		).toMatchObject({
			kind: "live",
			origin: "https://prod-iad-1.kernel.sh:8443",
			src: `${URL_A}&readOnly=true`,
			playing: false,
			toggles: false,
		});
		expect(
			run(
				{ type: "open", taskId: "a", mode: "watch", seq: 1 },
				{ type: "open", taskId: "a", mode: "watch", seq: 2 },
				{ type: "minted", seq: 1, url: URL_A },
			).kind,
		).toBe("minting");
	});

	it("switches control in place when Kernel can toggle, and reloads the frame when it cannot", () => {
		const live: ViewerEvent[] = [
			{ type: "open", taskId: "a", mode: "watch", seq: 1 },
			{ type: "minted", seq: 1, url: URL_A },
		];
		const toggled = run(
			...live,
			{ type: "kernel", event: { type: "KERNEL_CONNECTED", capabilities: ["setReadOnly"] } },
			{ type: "kernel", event: { type: "KERNEL_PLAYING", capabilities: [] } },
			{ type: "mode", mode: "control" },
		);
		expect(toggled).toMatchObject({
			mode: "control",
			src: `${URL_A}&readOnly=true`,
			playing: true,
			toggles: true,
		});

		const reloaded = run(
			...live,
			{ type: "kernel", event: { type: "KERNEL_PLAYING", capabilities: [] } },
			{ type: "mode", mode: "control" },
		);
		expect(reloaded).toMatchObject({ mode: "control", src: URL_A, playing: false });
	});

	it("reports a lost view with the reason and keeps the mode for Reconnect", () => {
		expect(
			run(
				{ type: "open", taskId: "a", mode: "control", seq: 1 },
				{ type: "minted", seq: 1, url: URL_A },
				{ type: "kernel", event: { type: "KERNEL_CONNECTION_FAILED", capabilities: [] } },
			),
		).toEqual({
			kind: "lost",
			taskId: "a",
			mode: "control",
			full: false,
			why: "The live view disconnected.",
		});
		expect(
			run(
				{ type: "open", taskId: "a", mode: "watch", seq: 1 },
				{ type: "mintFailed", seq: 1, why: "This browser has closed." },
			),
		).toMatchObject({ kind: "lost", why: "This browser has closed." });
	});

	it("keeps full screen when the same task reopens and drops it for another task", () => {
		const full: ViewerEvent[] = [
			{ type: "open", taskId: "a", mode: "watch", seq: 1 },
			{ type: "full", full: true },
		];
		expect(run(...full, { type: "open", taskId: "a", mode: "watch", seq: 1 })).toMatchObject({ full: true });
		expect(run(...full, { type: "open", taskId: "b", mode: "watch", seq: 1 })).toMatchObject({ full: false });
		expect(run(...full, { type: "close" })).toEqual({ kind: "closed" });
	});
});

const watching = (taskId: string) => ({ taskId, mode: "watch" as const });

describe("nextOpen", () => {
	it("pops a card when its browser opens or it starts waiting, closes a card that left, and keeps the rest", () => {
		expect(nextOpen([], [card("a", "working", false)], undefined)).toBe("keep");
		expect(nextOpen([card("a", "working", false)], [card("a", "working")], undefined)).toEqual({
			taskId: "a",
		});
		expect(nextOpen([], [card("a", "working")], undefined)).toEqual({ taskId: "a" });
		expect(nextOpen([card("a", "working")], [card("a", "waiting")], undefined)).toEqual({ taskId: "a" });
		expect(nextOpen([card("a", "working")], [card("a", "working")], undefined)).toBe("keep");
		expect(nextOpen([card("a", "waiting")], [card("a", "waiting")], watching("a"))).toBe("keep");
		expect(nextOpen([card("a", "working")], [], watching("a"))).toBe("close");
		expect(
			nextOpen([card("a", "working")], [card("a", "working"), card("b", "working")], watching("a")),
		).toEqual({ taskId: "b" });
	});

	it("pops only a waiting card on the first frame after load", () => {
		expect(nextOpen(undefined, [card("a", "working"), card("b", "waiting")], undefined)).toEqual({
			taskId: "b",
		});
		expect(nextOpen(undefined, [card("a", "working"), card("b", "waiting", false)], undefined)).toBe("keep");
	});

	it("closes a view whose browser closed, and never takes the view from the owner in control", () => {
		expect(nextOpen([card("a", "working")], [card("a", "working", false)], watching("a"))).toBe("close");
		const both = [card("a", "working"), card("b", "working")];
		expect(nextOpen([card("a", "working")], both, { taskId: "a", mode: "control" })).toBe("keep");
		expect(
			nextOpen(both, [card("a", "working"), card("b", "waiting")], { taskId: "a", mode: "control" }),
		).toBe("keep");
		expect(
			nextOpen(both, [card("a", "working", false), card("b", "working")], { taskId: "a", mode: "control" }),
		).toBe("close");
	});
});
