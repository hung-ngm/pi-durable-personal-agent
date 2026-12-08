import type { Activity, ApprovalCard, AuditEntry, Memory } from "@pi-agent/contracts";
import { ActivitySections } from "@web/activity/page";
import { unlinkGoogle } from "@web/lib/api";
import { MemorySections } from "@web/memory/page";
import { AccountCard, GoogleCard, linkError } from "@web/settings/page";
import { VaultList } from "@web/vault/page";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const noop = () => undefined;
const text = (html: string) => html.replace(/<[^>]*>/g, "|").replace(/\|+/g, "|");
const headings = (html: string) => [...html.matchAll(/<h2[^>]*>([^<]*)<\/h2>/g)].map(([, title]) => title);

const memory: Memory = {
	personalInfo: {
		firstName: "Ada",
		lastName: null,
		email: null,
		phone: null,
		dateOfBirth: null,
		addressLine1: null,
		addressLine2: null,
		city: null,
		region: "NSW",
		postalCode: null,
		countryCode: null,
	},
	profile: [
		{ id: "f1", text: "Prefers tea", updatedAt: 1 },
		{ id: "f2", text: "Lives in Sydney", updatedAt: 2 },
	],
	workstreams: [
		{
			id: "w1",
			updatedAt: "2026-11-28T00:00:00Z",
			content: {
				title: "Plan the trip",
				objective: "Book flights",
				status: "waiting",
				notes: "",
				nextStep: "Ask about dates",
				sources: [],
			},
		},
	],
};

describe("memory page", () => {
	it("shows the three sections with their counts", () => {
		const html = renderToStaticMarkup(createElement(MemorySections, { data: memory, onChanged: noop }));
		expect(headings(html)).toEqual(["Personal Info", "Profile (2 of 100)", "Workstreams (1 of 100)"]);
	});

	it("lays Personal Info out as labelled fields, two columns from sm up", () => {
		const html = renderToStaticMarkup(createElement(MemorySections, { data: memory, onChanged: noop }));
		expect(html).toMatch(/data-slot="field-group"[^>]*class="[^"]*sm:grid-cols-2/);
		expect(text(html)).toContain("|Date of birth (YYYY-MM-DD)|");
		expect(html).toMatch(/value="NSW"/);
	});

	it("lists facts and workstreams as items, with the status as a badge", () => {
		const html = renderToStaticMarkup(createElement(MemorySections, { data: memory, onChanged: noop }));
		expect(text(html)).toContain("|Prefers tea|Edit|Delete|");
		expect(text(html)).toContain("|Plan the trip|waiting|");
		expect(html).toMatch(/data-slot="badge"[^>]*>waiting</);
		expect(text(html)).toContain("|Next: Ask about dates|Edit|Forget|");
		expect(html).toMatch(/placeholder="A fact or preference"/);
	});

	it("shows an empty state for an empty list", () => {
		const html = renderToStaticMarkup(
			createElement(MemorySections, {
				data: { ...memory, profile: [], workstreams: [] },
				onChanged: noop,
			}),
		);
		expect(headings(html)).toContain("Profile (0 of 100)");
		expect(html.match(/data-slot="empty"/g)).toHaveLength(2);
		expect(text(html)).toContain("|None yet.|");
	});
});

const emptyActivity: Activity = {
	audit: { rows: [], next: null },
	routines: [],
	browserTasks: [],
	sandbox: { sessions: [], hosts: [], ports: [] },
};

const newest: AuditEntry = {
	key: "a2",
	action: "send_email",
	detail: "To ada@example.com: Trip dates",
	status: "outcome_unknown",
	outcome: null,
	startedAt: 2,
	endedAt: null,
};

const shared: AuditEntry = {
	key: "a1",
	action: "sandbox_host",
	detail: "example.com",
	status: "succeeded",
	outcome: "approved",
	startedAt: 1,
	endedAt: 1,
};

const fullActivity: Activity = {
	audit: { rows: [newest, shared], next: "cursor-1" },
	routines: [
		{
			id: "r1",
			title: "Morning brief",
			instruction: "Summarise my inbox",
			timing: { kind: "calendar", repeat: "daily", time: "08:00", tz: "Australia/Sydney" },
			missed: "skip",
			status: "paused",
			nextRunAt: null,
			failures: 10,
		},
	],
	browserTasks: [
		{
			id: "b1",
			title: "Find flights",
			status: "failure",
			domains: ["qantas.com", "virgin.com"],
			startedAt: 1,
			completedAt: 2,
			message: "No seats left",
		},
	],
	sandbox: {
		sessions: [
			{ id: "s2", startedAt: 3, endedAt: null },
			{ id: "s1", startedAt: 1, endedAt: 2 },
		],
		hosts: [{ host: "example.com", approvedAt: 1 }],
		ports: [{ port: 8080, createdAt: 1 }],
	},
};

const approval: ApprovalCard = {
	id: "p1",
	tool: "send_email",
	arguments: '{"to":"ada@example.com"}',
	expiresAt: 1,
};

const activity = (props: Partial<Parameters<typeof ActivitySections>[0]>) =>
	renderToStaticMarkup(
		createElement(ActivitySections, {
			data: emptyActivity,
			approvals: [],
			older: null,
			onLoadOlder: async () => undefined,
			onChanged: noop,
			...props,
		}),
	);

describe("activity page", () => {
	it("shows the five sections in order, each empty list as an Empty with a header", () => {
		const html = activity({});
		expect(headings(html)).toEqual([
			"Pending approvals",
			"Routines",
			"Browser tasks",
			"Sandbox",
			"Audit log",
		]);
		expect(html.match(/data-slot="empty"/g)).toHaveLength(7);
		expect(html.match(/data-slot="empty-header"/g)).toHaveLength(7);
		expect(text(html)).toContain("|Nothing waits for your approval.|");
		expect(text(html)).toContain("|Ask the agent for a reminder or a routine.|");
		expect(text(html)).toContain("|No risky actions yet.|");
		expect(html).not.toContain("Load older");
		expect(html).not.toContain('data-slot="table"');
	});

	it("fills every list, with each status as a badge", () => {
		const html = activity({ data: fullActivity, approvals: [approval] });
		expect(html).not.toContain('data-slot="empty"');
		expect(html).toContain('aria-label="Approval request"');
		expect(text(html)).toContain("|Approve |send_email|?|");
		for (const status of ["paused", "failure", "open", "closed", "outcome unknown", "succeeded"])
			expect(html).toMatch(new RegExp(`data-slot="badge"[^>]*>${status}<`));
		expect(text(html)).toContain("|Morning brief|paused|");
		expect(text(html)).toContain("qantas.com, virgin.com");
		expect(text(html)).toContain("|No seats left|");
		expect(text(html)).toContain("|example.com|");
		expect(text(html)).toMatch(/\|Remove\|/);
		expect(text(html)).toContain("|Port 8080|");
		expect(text(html)).toContain("|When|Action|Status|Detail|");
		expect(html.match(/data-slot="collapsible-trigger"/g)).toHaveLength(2);
		expect(text(html)).toContain("|Load older|");
	});

	it("lists the polled head, then each older row not in the head, and hides Load older at the end", () => {
		const html = activity({
			data: { ...emptyActivity, audit: { rows: [newest, shared], next: "cursor-1" } },
			older: {
				rows: [shared, { ...shared, key: "a0", action: "write_calendar" }],
				next: null,
			},
		});
		const actions = [...html.matchAll(/<td[^>]*>(send_email|sandbox_host|write_calendar)<\/td>/g)].map(
			([, a]) => a,
		);
		expect(actions).toEqual(["send_email", "sandbox_host", "write_calendar"]);
		expect(html).not.toContain("Load older");
	});
});

describe("vault page", () => {
	it("lists each handle with its origins and Delete", () => {
		const html = renderToStaticMarkup(
			createElement(VaultList, {
				items: [
					{
						id: "v1",
						name: "github",
						kind: "login",
						label: "GitHub",
						hint: "ada",
						origins: ["https://github.com"],
					},
					{ id: "v2", name: "wifi", kind: "note", label: "Home wifi", hint: "", origins: [] },
				],
				onDelete: noop,
			}),
		);
		const rows = text(html);
		expect(rows).toContain("|{{vault:github}}|Login|GitHub · ada|https://github.com|Delete|");
		expect(rows).toContain("|{{vault:wifi}}|Note|Home wifi|No origins|Delete|");
		expect(html.match(/data-slot="item"/g)).toHaveLength(2);
	});

	it("shows an empty state with no secrets", () => {
		const html = renderToStaticMarkup(createElement(VaultList, { items: [], onDelete: noop }));
		expect(html).toContain('data-slot="empty"');
		expect(text(html)).toContain("|None yet.|");
	});
});

describe("settings page", () => {
	it("offers Link Google when unlinked", () => {
		const html = renderToStaticMarkup(
			createElement(GoogleCard, { link: { status: "unlinked" }, onLink: noop, onUnlink: noop }),
		);
		expect(headings(html)).toEqual(["Google"]);
		expect(text(html)).toContain(
			"|Not linked. The agent cannot read Gmail, Calendar or Contacts.|Link Google|",
		);
		expect(html).not.toContain("Unlink");
	});

	it("names the linked account and the missing permissions", () => {
		const html = renderToStaticMarkup(
			createElement(GoogleCard, {
				link: {
					status: "linked",
					accountId: "a1",
					email: "ada@example.com",
					missingScopes: ["https://www.googleapis.com/auth/calendar"],
				},
				onLink: noop,
				onUnlink: noop,
			}),
		);
		expect(text(html)).toContain("|Google linked as ada@example.com|");
		expect(text(html)).toContain("Missing permissions: calendar. Link again to grant them.");
		expect(text(html)).toContain("|Link Google|Unlink|");
	});

	it("offers Sign out and names the signed-in address", () => {
		const html = renderToStaticMarkup(
			createElement(AccountCard, { email: "ada@example.com", onSignOut: noop }),
		);
		expect(headings(html)).toEqual(["Account"]);
		expect(text(html)).toContain("|Signed in as ada@example.com|");
		expect(text(html)).toContain("|Sign out|");
	});

	it("knows only its own link error codes", () => {
		expect(linkError("access_denied")).toBe("Google linking was cancelled.");
		expect(linkError("toString")).toBeUndefined();
		expect(linkError("__proto__")).toBeUndefined();
	});
});

describe("settings requests", () => {
	afterEach(() => vi.restoreAllMocks());

	it("unlinks Google with the provider id Better Auth requires", async () => {
		const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ status: true }));
		await unlinkGoogle("a1");
		expect(fetch).toHaveBeenCalledOnce();
		const [path, init] = fetch.mock.calls[0] ?? [];
		expect(path).toBe("/api/auth/unlink-account");
		expect(JSON.parse(String(init?.body))).toEqual({ providerId: "google", accountId: "a1" });
	});

	it("turns a failed fetch into a network error reply instead of throwing", async () => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
		expect(await unlinkGoogle("a1")).toEqual({
			ok: false,
			status: 0,
			error: "Network error",
			code: undefined,
		});
	});
});
