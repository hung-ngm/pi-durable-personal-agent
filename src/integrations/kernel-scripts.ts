export const SNAPSHOT_SCRIPT = `
const snapshot = await page.ariaSnapshot({ mode: "ai", timeout: 10000 });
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

export const WAIT_SCRIPT = `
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
	snapshot: await page.ariaSnapshot({ mode: "ai", timeout: 5000 }),
});
const base = await observe();
let seen = base;
let result = await check(input.expect, seen, base);
while (result === false && Date.now() + input.pollMs < deadline) {
	await page.waitForTimeout(input.pollMs);
	seen = await observe();
	result = await check(input.expect, seen, base);
}
const status = result === true ? "matched" : result === "stale" ? "stale_ref" : "timed_out";
return { value: { status, elapsedMs: Date.now() - started, title: seen.title }, url: page.url() };
`;

export const ACT_SCRIPT = `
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
	successor = { title: await page.title(), snapshot: await page.ariaSnapshot({ mode: "ai", timeout: 2000 }) };
} catch (error) {
	successor = { error: firstLine(error) };
}
return { value: { steps, boundary, detail, successor }, url: page.url() };
`;
