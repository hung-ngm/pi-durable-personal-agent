import { describe, expect, it } from "vitest";
import { FILL_SCRIPT, PROBE_SCRIPT, SNAPSHOT_SCRIPT } from "../src/integrations/kernel-scripts";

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
	return {
		frames: () => frames,
		url: () => frames[0]?.url(),
		title: async () => "Page",
		ariaSnapshot: async () => snapshot,
	};
}

type Page = ReturnType<typeof fakePage>;

async function runScript(body: string, page: Page, input: unknown) {
	const script = new Function("page", "context", "input", `return (async () => {\n${body}\n})();`) as (
		page: Page,
		context: unknown,
		input: unknown,
	) => Promise<{ value: Record<string, unknown> }>;
	return (await script(page, { pages: () => [page] }, input)).value;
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
