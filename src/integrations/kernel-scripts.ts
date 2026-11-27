const HIDE_VAULT_VALUES = `
const hideVaultValues = async (snapshot) => {
	const values = new Set();
	for (const frame of page.frames()) {
		const found = await frame
			.evaluate(() => {
				const found = [];
				const visit = (root) => {
					for (const element of root.querySelectorAll("*")) {
						if (element.hasAttribute("data-vault-secret")) found.push(element.value);
						if (element.shadowRoot) visit(element.shadowRoot);
					}
				};
				visit(document);
				return found;
			})
			.catch(() => []);
		for (const value of found) if (typeof value === "string" && value !== "") values.add(value);
	}
	if (values.size === 0) return snapshot;
	const shown = (raw) => {
		try {
			return raw.startsWith('"') ? JSON.parse(raw) : raw;
		} catch {
			return raw;
		}
	};
	const words = (text) => text.replace(/\\s+/g, " ").trim();
	const blockValues = new Set([...values].map(words));
	const indent = (line) => /^\\s*/.exec(line)[0].length;
	const lines = snapshot.split("\\n");
	const kept = [];
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index];
		const match = /^(.*?\\[ref=[^\\]]+\\](?: \\[[^\\]]*\\])*): (.*)$/.exec(line);
		if (match === null) kept.push(line);
		else if (/^[|>][-+]?$/.test(match[2])) {
			let end = index + 1;
			while (end < lines.length && (lines[end].trim() === "" || indent(lines[end]) > indent(line))) end += 1;
			const block = lines.slice(index + 1, end).join("\\n");
			if (blockValues.has(words(block))) {
				kept.push(match[1]);
				index = end - 1;
			} else kept.push(line);
		} else kept.push(values.has(shown(match[2])) ? match[1] : line);
	}
	return kept.join("\\n");
};
`;

export const SNAPSHOT_SCRIPT = `${HIDE_VAULT_VALUES}
const snapshot = await hideVaultValues(await page.ariaSnapshot({ mode: "ai", timeout: 10000 }));
return { value: { title: await page.title(), snapshot }, url: page.url() };
`;

export const TEXT_SCRIPT = `
if (input.ref === null) {
	const text = await page.locator("body").innerText({ timeout: 5000 });
	return { value: { found: true, text }, url: page.url() };
}
await page.ariaSnapshot({ mode: "ai", timeout: 10000 });
const target = page.locator("aria-ref=" + input.ref);
if ((await target.count()) === 0) return { value: { found: false }, url: page.url() };
const text = await target.innerText({ timeout: 2000 });
return { value: { found: true, text }, url: page.url() };
`;

export const WAIT_SCRIPT = `${HIDE_VAULT_VALUES}
const started = Date.now();
const deadline = started + input.timeoutMs;
const normalize = (value) => String(value).replace(/\\s+/g, " ").trim().toLowerCase();
const unquote = (raw) => {
	try {
		return JSON.parse('"' + raw + '"');
	} catch {
		return raw;
	}
};
const nodes = (snapshot) =>
	snapshot.split("\\n").flatMap((line) => {
		const match = /^\\s*- ([a-zA-Z]+)(?: "((?:[^"\\\\]|\\\\.)*)")?/.exec(line);
		return match === null ? [] : [{ role: match[1], name: match[2] === undefined ? undefined : unquote(match[2]) }];
	});
const refState = async (ref) => {
	const target = page.locator("aria-ref=" + ref);
	if ((await target.count()) === 0) return undefined;
	return target.evaluate((element) => {
		const aria = (name) => element.getAttribute(name);
		const checked =
			aria("aria-checked") === "mixed" || element.indeterminate === true
				? "mixed"
				: aria("aria-checked") !== null
					? aria("aria-checked") === "true"
					: element.checked === true;
		return {
			value: "value" in element ? String(element.value) : (element.textContent || "").trim(),
			checked,
			selected: aria("aria-selected") !== null ? aria("aria-selected") === "true" : element.selected === true,
			expanded: aria("aria-expanded") === "true",
		};
	});
};
const leaf = async (expect, seen, base) => {
	if (expect.type === "text")
		return normalize(seen.snapshot).includes(normalize(expect.text)) === (expect.exists !== false);
	if (expect.type === "role_name") {
		const found = nodes(seen.snapshot).some(
			(node) =>
				(expect.role === undefined || node.role === expect.role) &&
				(expect.name === undefined || node.name === expect.name),
		);
		return found === (expect.exists !== false);
	}
	if (expect.type === "ref") {
		const state = await refState(expect.ref);
		if (state === undefined) return "stale";
		return ["value", "checked", "selected", "expanded"].every(
			(key) => expect[key] === undefined || state[key] === expect[key],
		);
	}
	const current = expect.type === "url" ? seen.url : seen.title;
	const initial = expect.type === "url" ? base.url : base.title;
	return (
		(expect.equals === undefined || current === expect.equals) &&
		(expect.contains === undefined || current.includes(expect.contains)) &&
		(expect.changed === undefined || (current !== initial) === expect.changed)
	);
};
const check = async (expect, seen, base) => {
	const leaves = expect.all ?? expect.any ?? [expect];
	const results = [];
	for (const item of leaves) results.push(await leaf(item, seen, base));
	if (results.includes("stale")) return "stale";
	return expect.any === undefined ? results.every((result) => result === true) : results.includes(true);
};
const observe = async () => ({
	url: page.url(),
	title: await page.title(),
	snapshot: await hideVaultValues(await page.ariaSnapshot({ mode: "ai", timeout: 5000 })),
});
const base = await observe();
let seen = base;
let result = await check(input.expect, seen, base);
while (result === false && Date.now() < deadline) {
	await page.waitForTimeout(Math.min(input.pollMs, deadline - Date.now()));
	seen = await observe();
	result = await check(input.expect, seen, base);
}
const status = result === true ? "matched" : result === "stale" ? "stale_ref" : "timed_out";
return { value: { status, elapsedMs: Date.now() - started, title: seen.title }, url: page.url() };
`;

export const ACT_SCRIPT = `${HIDE_VAULT_VALUES}
const started = Date.now();
const deadline = started + input.budgetMs;
const keyNames = {
	return: "Enter",
	enter: "Enter",
	ctrl: "Control",
	control: "Control",
	cmd: "Meta",
	command: "Meta",
	meta: "Meta",
	super: "Meta",
	alt: "Alt",
	option: "Alt",
	shift: "Shift",
	esc: "Escape",
	escape: "Escape",
	del: "Delete",
	delete: "Delete",
	backspace: "Backspace",
	tab: "Tab",
	space: "Space",
	up: "ArrowUp",
	down: "ArrowDown",
	left: "ArrowLeft",
	right: "ArrowRight",
	arrowup: "ArrowUp",
	arrowdown: "ArrowDown",
	arrowleft: "ArrowLeft",
	arrowright: "ArrowRight",
	pageup: "PageUp",
	pagedown: "PageDown",
	page_up: "PageUp",
	page_down: "PageDown",
	home: "Home",
	end: "End",
};
const key = (text) =>
	text
		.split("+")
		.map((part) => part.trim())
		.map((part) => keyNames[part.toLowerCase()] ?? part)
		.join("+");
const firstLine = (error) => String((error && error.message) || error).split("\\n")[0];
const steps = [];
const dialogs = [];
let boundary = null;
let detail = null;
let navigated = false;
const onDialog = (dialog) => {
	dialogs.push(dialog.message());
	dialog.dismiss().catch(() => undefined);
};
const onNavigated = (frame) => {
	if (frame === page.mainFrame()) navigated = true;
};
const pagesBefore = context.pages().length;
page.on("dialog", onDialog);
page.on("framenavigated", onNavigated);
try {
	await page.ariaSnapshot({ mode: "ai", timeout: 5000 });
	for (const [index, step] of input.steps.entries()) {
		const left = deadline - Date.now();
		if (left <= 0) {
			boundary = "timeout";
			break;
		}
		const timeout = Math.min(left, 3000);
		const target = "ref" in step ? page.locator("aria-ref=" + step.ref) : null;
		if (target !== null && (await target.count()) === 0) {
			steps.push({ index, type: step.type, outcome: "stale" });
			boundary = "stale_ref";
			detail = step.ref;
			break;
		}
		try {
			if (step.type === "click")
				await target.click({
					button: step.button ?? "left",
					clickCount: step.num_clicks ?? 1,
					modifiers: (step.modifiers ?? []).map(key),
					timeout,
				});
			else if (step.type === "hover") await target.hover({ timeout });
			else if (step.type === "fill") {
				if (typeof step.value === "boolean") await target.setChecked(step.value, { timeout });
				else if ((await target.evaluate((element) => element.tagName)) === "SELECT")
					await target.selectOption(String(step.value), { timeout });
				else await target.fill(String(step.value), { timeout });
			} else if (step.type === "type") await page.keyboard.type(step.text);
			else if (step.type === "key") {
				for (let count = 0; count < (step.repeat ?? 1); count += 1) await page.keyboard.press(key(step.text));
			} else if (step.type === "scroll_to") await target.scrollIntoViewIfNeeded({ timeout });
			else if (step.type === "wait") await page.waitForTimeout(Math.min(step.ms ?? 500, left));
			steps.push({ index, type: step.type, outcome: "dispatched" });
		} catch (error) {
			steps.push({ index, type: step.type, outcome: "failed", error: firstLine(error) });
			boundary = "action_failed";
			break;
		}
		if (dialogs.length > 0) {
			boundary = "dialog";
			detail = dialogs[0];
			break;
		}
		if (context.pages().length > pagesBefore) {
			boundary = "new_tab";
			break;
		}
		if (navigated) {
			boundary = "navigation";
			break;
		}
	}
} finally {
	page.off("dialog", onDialog);
	page.off("framenavigated", onNavigated);
}
let successor;
try {
	if (navigated) await page.waitForLoadState("domcontentloaded", { timeout: 1000 });
	successor = {
		title: await page.title(),
		snapshot: await hideVaultValues(await page.ariaSnapshot({ mode: "ai", timeout: 2000 })),
	};
} catch (error) {
	successor = { error: firstLine(error) };
}
return { value: { steps, boundary, detail, successor }, url: page.url() };
`;

export const IMAGE_SCRIPT = `
const encode = (bytes, mediaType) => ({
	value: { found: true, status: 200, mediaType, data: bytes.toString("base64") },
	url: page.url(),
});
if (input.source === "full_page") {
	const size = await page.evaluate(() => ({
		width: document.documentElement.scrollWidth,
		height: document.documentElement.scrollHeight,
	}));
	const width = Math.max(1, Math.min(size.width, input.maxSide - 1));
	const height = Math.max(1, Math.min(size.height, input.maxSide - width));
	const clip = { x: 0, y: 0, width, height };
	return encode(await page.screenshot({ fullPage: true, type: "jpeg", quality: 80, clip }), "image/jpeg");
}
await page.ariaSnapshot({ mode: "ai", timeout: 10000 });
const target = page.locator("aria-ref=" + input.ref);
if ((await target.count()) === 0) return { value: { found: false }, url: page.url() };
if (input.source === "element") return encode(await target.screenshot({ type: "png", timeout: 5000 }), "image/png");
const source = await target.evaluate((node) => {
	const image = node instanceof HTMLImageElement ? node : node.querySelector("img");
	return image === null ? null : image.currentSrc || image.src;
});
if (source === null || !/^https?:/.test(source)) return { value: { found: true, image: false }, url: page.url() };
const response = await context.request.get(source, { timeout: 15000 });
const body = await response.body();
return {
	value: {
		found: true,
		status: response.status(),
		mediaType: (response.headers()["content-type"] ?? "").split(";")[0].trim().toLowerCase(),
		data: body.toString("base64"),
	},
	url: page.url(),
};
`;

const FRAME_ORIGIN = `
const frameOrigin = (url) => {
	try {
		const parsed = new URL(url);
		return parsed.protocol === "https:" ? parsed.origin : "null";
	} catch {
		return "null";
	}
};
`;

const FOCUSED = `
let active = document.activeElement;
while (active !== null && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
`;

const FIELDS = `
	const skipped = ["hidden", "submit", "button", "reset", "file", "image", "checkbox", "radio", "range", "color"];
	const fillable = (element) =>
		(element instanceof HTMLInputElement ? !skipped.includes(element.type) : element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) &&
		!element.disabled &&
		!element.readOnly &&
		element.getClientRects().length > 0;
	const tokens = (element) => (element.getAttribute("autocomplete") || "").toLowerCase().split(/\\s+/).filter(Boolean);
	const hints = (element) =>
		[element.name, element.id, element.getAttribute("placeholder"), element.getAttribute("aria-label"), ...[...(element.labels || [])].map((label) => label.textContent)]
			.filter(Boolean)
			.join(" ")
			.toLowerCase();
	const controls = (active.form ? [...active.form.elements] : [active]).filter(fillable);
	const chosen = new Map();
	const take = (role, element) => {
		if (!chosen.has(role) && ![...chosen.values()].includes(element)) chosen.set(role, element);
	};
	const CARD = [
		["cc-number", /card.?(num|no)|cc.?num|cardnumber/],
		["cc-csc", /cvc|cvv|csc|security.?code|card.?code/],
		["cc-exp-month", /exp\\w*.?(month|mm)|^mm$/],
		["cc-exp-year", /exp\\w*.?(year|yy)|^yy(yy)?$/],
		["cc-exp", /expir|exp.?date|mm.?\\/?.?yy/],
		["cc-name", /name.?on.?card|card.?holder|cc.?name/],
		["postal-code", /zip|postal/],
	];
	for (const element of kind === "note" ? (fillable(active) ? [active] : []) : controls) {
		const marks = tokens(element);
		const hint = hints(element);
		if (marks.includes("new-password") || marks.includes("one-time-code")) continue;
		if (kind === "note") take("value", element);
		else if (kind === "login") {
			if (/(new|confirm|repeat|retype|create).?pass/.test(hint)) continue;
			if (marks.includes("current-password") || element.type === "password") take("password", element);
			else if (marks.includes("username") || marks.includes("email") || element.type === "email" || /user|e-?mail|login|account|identifier/.test(hint))
				take("username", element);
		} else {
			const token = CARD.find(([role]) => marks.includes(role));
			const guess = token ?? CARD.find(([, pattern]) => pattern.test(hint));
			if (guess !== undefined) take(guess[0], element);
		}
	}
	if (kind === "login" && !chosen.has("password") && controls.some((element) => tokens(element).includes("new-password")))
		chosen.clear();
`;

export const PROBE_SCRIPT = `${FRAME_ORIGIN}
const candidates = [];
for (const [index, frame] of page.frames().entries()) {
	const state = await frame
		.evaluate(() => {
			${FOCUSED}
			return { focused: document.hasFocus(), control: active !== null && active.matches("input, textarea, select") };
		})
		.catch(() => null);
	if (state !== null && state.control) candidates.push({ index, frame, focused: state.focused });
}
const focused = candidates.filter((candidate) => candidate.focused);
const pick = focused.length === 1 ? focused[0] : focused.length === 0 && candidates.length === 1 ? candidates[0] : undefined;
if (pick === undefined) return { value: { status: "no_focus" }, url: page.url() };
const url = pick.frame.url();
const roles = await pick.frame
	.evaluate((kind) => {
		${FOCUSED}
		${FIELDS}
		return [...chosen.keys()];
	}, input.kind)
	.catch(() => null);
if (roles === null) return { value: { status: "no_focus" }, url: page.url() };
return {
	value: { status: roles.length === 0 ? "no_fields" : "ok", origin: frameOrigin(url), frame: { index: pick.index, url }, roles },
	url: page.url(),
};
`;

export const FILL_SCRIPT = `${FRAME_ORIGIN}
const frame = page.frames()[input.frame.index];
if (frame === undefined || frame.url() !== input.frame.url)
	return { value: { filledClaims: [], success: false, reason: "frame" }, url: page.url() };
if (frameOrigin(frame.url()) !== input.origin)
	return { value: { filledClaims: [], success: false, reason: "origin" }, url: page.url() };
const filled = await frame
	.evaluate(
		({ kind, origin, values }) => {
			if (location.origin !== origin) return { filledClaims: [], success: false, reason: "origin" };
			${FOCUSED}
			${FIELDS}
			const fit = (element, role, value) => {
				if (role === "cc-exp-year" && element.maxLength === 2) return value.slice(-2);
				return value;
			};
			const option = (select, value) =>
				[...select.options].find(
					(candidate) =>
						candidate.value === value ||
						candidate.text.trim() === value ||
						(/^\\d+$/.test(value) && /^\\d+$/.test(candidate.value) && (Number(candidate.value) === Number(value) || candidate.value === value.slice(-2))),
				);
			const filledClaims = [];
			for (const [role, value] of Object.entries(values)) {
				const element = chosen.get(role);
				if (element === undefined) continue;
				element.focus();
				if (element instanceof HTMLSelectElement) {
					const match = option(element, value);
					if (match === undefined) continue;
					element.value = match.value;
				} else {
					const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
					Object.getOwnPropertyDescriptor(prototype, "value").set.call(element, fit(element, role, value));
					element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertReplacementText" }));
				}
				element.setAttribute("data-vault-secret", role);
				element.dispatchEvent(new Event("change", { bubbles: true }));
				filledClaims.push(role);
			}
			return { filledClaims, success: filledClaims.length === Object.keys(values).length };
		},
		{ kind: input.kind, origin: input.origin, values: input.values },
	)
	.catch(() => ({ filledClaims: [], success: false, reason: "frame" }));
return { value: filled, url: page.url() };
`;

const MASK_STYLE = `[data-vault-secret], input[type="password"] { color: transparent !important; -webkit-text-fill-color: transparent !important; text-shadow: none !important; caret-color: transparent !important; background: #000 !important; }`;

const maskScript = (operation: string) => `
for (const current of context.pages())
	for (const frame of current.frames())
		await frame
			.evaluate(({ id, css }) => {
				const shadowRoots = (root) =>
					[...root.querySelectorAll("*")].flatMap((element) =>
						element.shadowRoot ? [element.shadowRoot, ...shadowRoots(element.shadowRoot)] : [],
					);
				${operation}
			}, { id: "vault-screenshot-mask", css: ${JSON.stringify(MASK_STYLE)} })
			.catch(() => undefined);
return { value: { done: true }, url: page.url() };
`;

export const MASK_ADD_SCRIPT = maskScript(`
const mask = () => {
	const style = document.createElement("style");
	style.id = id;
	style.textContent = css;
	return style;
};
const existing = document.getElementById(id);
if (existing !== null) existing.dataset.refs = String(Number(existing.dataset.refs || "0") + 1);
else {
	const style = mask();
	style.dataset.refs = "1";
	document.documentElement.append(style);
}
for (const root of shadowRoots(document)) if (root.getElementById(id) === null) root.append(mask());
`);

export const MASK_REMOVE_SCRIPT = maskScript(`
const style = document.getElementById(id);
if (style === null) return;
const refs = Number(style.dataset.refs || "1") - 1;
if (refs > 0) {
	style.dataset.refs = String(refs);
	return;
}
style.remove();
for (const root of shadowRoots(document)) root.getElementById(id)?.remove();
`);
