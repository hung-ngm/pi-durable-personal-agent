import { unlinkGoogle } from "@web/lib/api";
import { MemorySections } from "@web/memory/page";
import { AccountCard, GoogleCard, linkError } from "@web/settings/page";
import { VaultList } from "@web/vault/page";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemoryResponse } from "../../shared/contracts";

const noop = () => undefined;
const text = (html: string) => html.replace(/<[^>]*>/g, "|").replace(/\|+/g, "|");
const headings = (html: string) => [...html.matchAll(/<h2[^>]*>([^<]*)<\/h2>/g)].map(([, title]) => title);

const memory: MemoryResponse = {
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
	routines: [],
};

describe("memory page", () => {
	it("shows the four sections with their counts", () => {
		const html = renderToStaticMarkup(createElement(MemorySections, { data: memory, onChanged: noop }));
		expect(headings(html)).toEqual([
			"Personal Info",
			"Profile (2 of 100)",
			"Workstreams (1 of 100)",
			"Routines",
		]);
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
		expect(html.match(/data-slot="empty"/g)).toHaveLength(3);
		expect(text(html)).toContain("|None yet.|");
		expect(text(html)).toContain("|Ask the agent for a reminder or a routine.|");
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
