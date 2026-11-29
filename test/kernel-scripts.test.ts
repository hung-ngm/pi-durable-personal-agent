import { describe, expect, it } from "vitest";
import { redact } from "../src/agent/tools/untrusted";
import {
	ACT_SCRIPT,
	FILL_SCRIPT,
	IMAGE_SCRIPT,
	MASK_ADD_SCRIPT,
	MASK_REMOVE_SCRIPT,
	PROBE_SCRIPT,
	SNAPSHOT_SCRIPT,
} from "../src/integrations/kernel-scripts";

type Root = { children: FakeElement[]; activeElement: FakeElement | null };

const selectorParts = (selector: string) =>
	[...selector.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)].map(([, name, value]) => ({ name, value }));

function query(root: Root, selector: string): FakeElement[] {
	const all = root.children;
	if (selector === "*") return all;
	const parts = selectorParts(selector);
	return all.filter((element) =>
		parts.every(({ name, value }) =>
			value === undefined ? element.attributes.has(name ?? "") : element.attributes.get(name ?? "") === value,
		),
	);
}

class FakeRoot implements Root {
	activeElement: FakeElement | null = null;
	children: FakeElement[];
	constructor(children: FakeElement[] = []) {
		this.children = children;
	}
	querySelectorAll(selector: string) {
		return query(this, selector);
	}
	querySelector(selector: string) {
		return query(this, selector)[0] ?? null;
	}
	getElementById(id: string) {
		return this.children.find((child) => child.id === id) ?? null;
	}
	append(element: FakeElement) {
		element.parent = this;
		this.children.push(element);
	}
}

class FakeDocument extends FakeRoot {
	documentElement = { append: (element: FakeElement) => this.append(element) };
	createElement(tagName: string) {
		return new FakeElement(tagName.toUpperCase());
	}
}

class FakeElement {
	attributes = new Map<string, string>();
	shadowRoot: FakeRoot | null = null;
	form: { elements: FakeElement[] } | null = null;
	labels: { textContent: string }[] = [];
	disabled = false;
	readOnly = false;
	name = "";
	id = "";
	type = "text";
	maxLength = -1;
	events: string[] = [];
	contents = "";
	dataset: Record<string, string> = {};
	textContent = "";
	parent: FakeRoot | null = null;
	tagName: string;
	constructor(tagName: string, fields: Partial<Pick<FakeElement, "name" | "id" | "type">> = {}) {
		this.tagName = tagName;
		Object.assign(this, fields);
	}
	hasAttribute(name: string) {
		return this.attributes.has(name);
	}
	getAttribute(name: string) {
		return this.attributes.get(name) ?? null;
	}
	setAttribute(name: string, value: string) {
		this.attributes.set(name, String(value));
	}
	matches(selector: string) {
		return selector
			.split(",")
			.map((part) => part.trim())
			.includes(this.tagName.toLowerCase());
	}
	getClientRects() {
		return [{}];
	}
	focus() {}
	remove() {
		if (this.parent !== null) this.parent.children = this.parent.children.filter((child) => child !== this);
		this.parent = null;
	}
	dispatchEvent(event: { type: string }) {
		this.events.push(event.type);
		return true;
	}
}

class FakeInput extends FakeElement {
	constructor(fields: Partial<Pick<FakeElement, "name" | "id" | "type">> = {}) {
		super("INPUT", fields);
	}
	get value() {
		return this.contents;
	}
	set value(next: string) {
		this.contents = next;
	}
}
class FakeTextArea extends FakeInput {}
class FakeSelect extends FakeInput {}

class FakeEvent {
	type: string;
	constructor(type: string) {
		this.type = type;
	}
}

type FrameSpec = { url: string; selfOrigin?: string; document: FakeRoot; hasFocus?: boolean };

function fakeFrame(spec: FrameSpec) {
	const location = { href: spec.url, origin: URL.canParse(spec.url) ? new URL(spec.url).origin : "null" };
	const document = Object.assign(spec.document, { hasFocus: () => spec.hasFocus ?? true });
	return {
		url: () => spec.url,
		evaluate: async (callback: (argument: unknown) => unknown, argument?: unknown) => {
			const browser = new Function(
				"document",
				"self",
				"location",
				"HTMLInputElement",
				"HTMLTextAreaElement",
				"HTMLSelectElement",
				"InputEvent",
				"Event",
				"argument",
				`return (${callback.toString()})(argument);`,
			);
			return browser(
				document,
				{ origin: spec.selfOrigin ?? location.origin },
				location,
				FakeInput,
				FakeTextArea,
				FakeSelect,
				FakeEvent,
				FakeEvent,
				argument,
			);
		},
	};
}

function fakePage(frames: ReturnType<typeof fakeFrame>[], snapshot = "") {
	const page = {
		snapshots: 0,
		shot: undefined as unknown,
		size: { width: 0, height: 0 },
		frames: () => frames,
		url: () => frames[0]?.url(),
		title: async () => "Page",
		ariaSnapshot: async () => {
			page.snapshots += 1;
			return snapshot;
		},
		clicks: [] as string[],
		locator: (selector: string) => ({
			count: async () => (selector === "aria-ref=e1" ? 1 : 0),
			click: async () => {
				page.clicks.push(selector);
			},
		}),
		waitForLoadState: async () => undefined,
		evaluate: async () => page.size,
		screenshot: async (options: unknown) => {
			page.shot = options;
			return { toString: () => "" };
		},
	};
	return page;
}

type Page = ReturnType<typeof fakePage>;

async function runScript(body: string, page: Page, input: unknown) {
	const script = new Function("page", "context", "input", `return (async () => {\n${body}\n})();`) as (
		page: Page,
		context: unknown,
		input: unknown,
	) => Promise<Record<string, unknown>>;
	return script(page, { pages: () => [page] }, input);
}

function loginForm() {
	const username = new FakeInput({ name: "login", type: "text" });
	const password = new FakeInput({ name: "password", type: "password" });
	const form = { elements: [username, password] };
	username.form = form;
	password.form = form;
	const document = new FakeRoot([username, password]);
	document.activeElement = password;
	return { username, password, document };
}

const vaultAttributes = (element: FakeElement) =>
	[...element.attributes.keys()].filter((name) => name.startsWith("data-vault"));

describe("vault autofill scripts", () => {
	it("takes the origin from frame.url(), not a page that spoofs self.origin", async () => {
		const { username, password, document } = loginForm();
		const page = fakePage([
			fakeFrame({ url: "https://evil.com/phish", selfOrigin: "https://github.com", document }),
		]);

		const probe = await runScript(PROBE_SCRIPT, page, { kind: "login" });
		expect(probe).toMatchObject({
			status: "ok",
			origin: "https://evil.com",
			roles: ["username", "password"],
		});

		const fill = await runScript(FILL_SCRIPT, page, {
			kind: "login",
			origin: "https://github.com",
			frame: { index: 0, url: "https://evil.com/phish" },
			values: { username: "octo", password: "s3cr3t-pass" },
		});
		expect(fill).toMatchObject({ success: false, reason: "origin" });
		expect([username.value, password.value]).toEqual(["", ""]);
		expect([...vaultAttributes(username), ...vaultAttributes(password)]).toEqual([]);
	});

	it("gives a srcdoc or about:blank frame no https origin, even when it inherits one", async () => {
		for (const url of ["about:srcdoc", "about:blank", "data:text/html,<input>"]) {
			const { password, document } = loginForm();
			const page = fakePage([fakeFrame({ url, selfOrigin: "https://github.com", document })]);

			const probe = await runScript(PROBE_SCRIPT, page, { kind: "login" });
			expect(probe.origin).toBe("null");
			const fill = await runScript(FILL_SCRIPT, page, {
				kind: "login",
				origin: "https://github.com",
				frame: { index: 0, url },
				values: { password: "s3cr3t-pass" },
			});
			expect(fill).toMatchObject({ success: false, reason: "origin" });
			expect(password.value).toBe("");
		}
	});

	it("marks no field during the probe, and marks only the fields it fills", async () => {
		const { username, password, document } = loginForm();
		const page = fakePage([fakeFrame({ url: "https://github.com/login", document })]);

		await runScript(PROBE_SCRIPT, page, { kind: "login" });
		expect([...vaultAttributes(username), ...vaultAttributes(password)]).toEqual([]);

		const fill = await runScript(FILL_SCRIPT, page, {
			kind: "login",
			origin: "https://github.com",
			frame: { index: 0, url: "https://github.com/login" },
			values: { password: "s3cr3t-pass" },
		});
		expect(fill).toEqual({ filledClaims: ["password"], success: true });
		expect(password.value).toBe("s3cr3t-pass");
		expect(password.getAttribute("data-vault-secret")).toBe("password");
		expect(vaultAttributes(username)).toEqual([]);
	});

	it("finds a field focused inside nested shadow roots, and hides its value from the snapshot", async () => {
		const password = new FakeInput({ name: "password", type: "password" });
		const inner = new FakeElement("LOGIN-FIELD");
		inner.shadowRoot = new FakeRoot([password]);
		inner.shadowRoot.activeElement = password;
		const outer = new FakeElement("LOGIN-FORM");
		outer.shadowRoot = new FakeRoot([inner]);
		outer.shadowRoot.activeElement = inner;
		const document = new FakeRoot([outer]);
		document.activeElement = outer;
		const page = fakePage(
			[fakeFrame({ url: "https://github.com/login", document })],
			'- textbox "Password" [ref=e1]: s3cr3t-pass',
		);

		const probe = await runScript(PROBE_SCRIPT, page, { kind: "login" });
		expect(probe).toMatchObject({ status: "ok", origin: "https://github.com", roles: ["password"] });
		const fill = await runScript(FILL_SCRIPT, page, {
			kind: "login",
			origin: "https://github.com",
			frame: { index: 0, url: "https://github.com/login" },
			values: { password: "s3cr3t-pass" },
		});
		expect(fill).toEqual({ filledClaims: ["password"], success: true });
		expect(password.value).toBe("s3cr3t-pass");

		const shown = await runScript(SNAPSHOT_SCRIPT, page, null);
		expect(shown.snapshot).toBe('- textbox "Password" [ref=e1]');
	});
});

function filledField(value: string) {
	const field = new FakeInput({ name: "password", type: "password" });
	field.value = value;
	field.setAttribute("data-vault-secret", "password");
	return field;
}

describe("snapshot, act, mask and image scripts", () => {
	it("hides a vault value after extra [attr] brackets and in a YAML block scalar", async () => {
		const note = filledField("first line\nsecond line");
		const document = new FakeRoot([filledField("s3cr3t-pass"), note]);
		const page = fakePage(
			[fakeFrame({ url: "https://github.com/login", document })],
			[
				'- textbox "Password" [ref=e1] [active]: "s3cr3t-pass"',
				'- textbox "Notes" [ref=e2]: |-',
				"  first line",
				"  second line",
				'- textbox "Folded" [ref=e3] [cursor=pointer]: >',
				"    first line",
				"    second line",
				'- button "Sign in" [ref=e4]',
			].join("\n"),
		);

		const shown = await runScript(SNAPSHOT_SCRIPT, page, null);
		expect(shown.snapshot).toBe(
			[
				'- textbox "Password" [ref=e1] [active]',
				'- textbox "Notes" [ref=e2]',
				'- textbox "Folded" [ref=e3] [cursor=pointer]',
				'- button "Sign in" [ref=e4]',
			].join("\n"),
		);
	});

	it("clicks one ref and returns the successor snapshot with the vault value hidden", async () => {
		const document = new FakeRoot([filledField("s3cr3t-pass")]);
		const page = fakePage(
			[fakeFrame({ url: "https://github.com/login", document })],
			'- textbox "Password" [ref=e1]: s3cr3t-pass',
		);

		const acted = await runScript(ACT_SCRIPT, page, { action: { type: "click", ref: "e1" } });
		expect(acted).toEqual({
			outcome: "done",
			error: null,
			successor: { title: "Page", snapshot: '- textbox "Password" [ref=e1]' },
		});
		expect(page.clicks).toEqual(["aria-ref=e1"]);
	});

	it("dispatches nothing for a ref the page no longer has", async () => {
		const page = fakePage(
			[fakeFrame({ url: "https://example.com/", document: new FakeRoot() })],
			"- heading",
		);

		const acted = await runScript(ACT_SCRIPT, page, { action: { type: "click", ref: "e7" } });
		expect(acted.outcome).toBe("stale");
		expect(page.clicks).toEqual([]);
	});

	it("puts the screenshot mask into open shadow roots, and takes it out again", async () => {
		const inner = new FakeElement("SECRET-FIELD");
		inner.shadowRoot = new FakeRoot([filledField("s3cr3t-pass")]);
		const host = new FakeElement("LOGIN-FORM");
		host.shadowRoot = new FakeRoot([inner]);
		const document = new FakeDocument([host]);
		const page = fakePage([fakeFrame({ url: "https://github.com/login", document })]);
		const masks = () =>
			[document, host.shadowRoot, inner.shadowRoot].map(
				(root) => root?.children.filter((child) => child.tagName === "STYLE").length,
			);

		await runScript(MASK_ADD_SCRIPT, page, null);
		await runScript(MASK_ADD_SCRIPT, page, null);
		expect(masks()).toEqual([1, 1, 1]);
		expect(inner.shadowRoot.children.at(-1)?.textContent).toContain("[data-vault-secret]");
		await runScript(MASK_REMOVE_SCRIPT, page, null);
		expect(masks()).toEqual([1, 1, 1]);
		await runScript(MASK_REMOVE_SCRIPT, page, null);
		expect(masks()).toEqual([0, 0, 0]);
	});

	it("masks vault fields only while the image script takes its picture, and unmasks when the picture fails", async () => {
		const document = new FakeDocument([filledField("s3cr3t-pass")]);
		const page = fakePage([fakeFrame({ url: "https://github.com/login", document })]);
		const masks = () => document.children.filter((child) => child.tagName === "STYLE").length;
		const seen: number[] = [];
		page.screenshot = async (options: unknown) => {
			seen.push(masks());
			page.shot = options;
			return { toString: () => "" };
		};

		await runScript(IMAGE_SCRIPT, page, { source: "full_page", maxSide: 10_000 });
		expect([seen, masks()]).toEqual([[1], 0]);
		page.screenshot = async () => {
			seen.push(masks());
			throw new Error("the page crashed");
		};
		await expect(runScript(IMAGE_SCRIPT, page, { source: "full_page", maxSide: 10_000 })).rejects.toThrow(
			"the page crashed",
		);
		expect([seen, masks()]).toEqual([[1, 1], 0]);
	});

	it("clips a full-page picture of an empty page to at least 1 by 1", async () => {
		const page = fakePage([fakeFrame({ url: "https://example.com/", document: new FakeRoot() })]);

		await runScript(IMAGE_SCRIPT, page, { source: "full_page", maxSide: 10_000 });
		expect(page.shot).toMatchObject({ clip: { x: 0, y: 0, width: 1, height: 1 } });
	});
});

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
