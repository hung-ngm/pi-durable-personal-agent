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
return { title: await page.title(), snapshot };
`;

export const ACT_SCRIPT = `${HIDE_VAULT_VALUES}
const action = input.action;
const firstLine = (error) => String((error && error.message) || error).split("\\n")[0];
await page.ariaSnapshot({ mode: "ai", timeout: 5000 });
const target = "ref" in action ? page.locator("aria-ref=" + action.ref) : null;
if (target !== null && (await target.count()) === 0) return { outcome: "stale", error: null, successor: { error: "stale ref" } };
let outcome = "done";
let error = null;
try {
	if (action.type === "click") await target.click({ timeout: 3000 });
	else if (action.type === "hover") await target.hover({ timeout: 3000 });
	else if (action.type === "scroll") await target.scrollIntoViewIfNeeded({ timeout: 3000 });
	else if (action.type === "fill") await target.fill(action.value, { timeout: 3000 });
	else if (action.type === "select") await target.selectOption(action.value, { timeout: 3000 });
	else if (action.type === "press") await page.keyboard.press(action.key);
	else await page.waitForTimeout(action.ms);
} catch (caught) {
	outcome = "failed";
	error = firstLine(caught);
}
let successor;
try {
	await page.waitForLoadState("domcontentloaded", { timeout: 1000 }).catch(() => undefined);
	successor = {
		title: await page.title(),
		snapshot: await hideVaultValues(await page.ariaSnapshot({ mode: "ai", timeout: 2000 })),
	};
} catch (caught) {
	successor = { error: firstLine(caught) };
}
return { outcome, error, successor };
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
if (pick === undefined) return { status: "no_focus" };
const url = pick.frame.url();
const roles = await pick.frame
	.evaluate((kind) => {
		${FOCUSED}
		${FIELDS}
		return [...chosen.keys()];
	}, input.kind)
	.catch(() => null);
if (roles === null) return { status: "no_focus" };
return { status: roles.length === 0 ? "no_fields" : "ok", origin: frameOrigin(url), frame: { index: pick.index, url }, roles };
`;

export const FILL_SCRIPT = `${FRAME_ORIGIN}
const frame = page.frames()[input.frame.index];
if (frame === undefined || frame.url() !== input.frame.url)
	return { filledClaims: [], success: false, reason: "frame" };
if (frameOrigin(frame.url()) !== input.origin)
	return { filledClaims: [], success: false, reason: "origin" };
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
return filled;
`;

const MASK_STYLE = `[data-vault-secret], input[type="password"] { color: transparent !important; -webkit-text-fill-color: transparent !important; text-shadow: none !important; caret-color: transparent !important; background: #000 !important; }`;

const VAULT_MASK = `
const vaultMask = async (operation) => {
	for (const current of context.pages())
		for (const frame of current.frames())
			await frame
				.evaluate(({ id, css, operation }) => {
					const shadowRoots = (root) =>
						[...root.querySelectorAll("*")].flatMap((element) =>
							element.shadowRoot ? [element.shadowRoot, ...shadowRoots(element.shadowRoot)] : [],
						);
					const mask = () => {
						const style = document.createElement("style");
						style.id = id;
						style.textContent = css;
						return style;
					};
					const existing = document.getElementById(id);
					if (operation === "add") {
						if (existing !== null) existing.dataset.refs = String(Number(existing.dataset.refs || "0") + 1);
						else {
							const style = mask();
							style.dataset.refs = "1";
							document.documentElement.append(style);
						}
						for (const root of shadowRoots(document)) if (root.getElementById(id) === null) root.append(mask());
						return;
					}
					if (existing === null) return;
					const refs = Number(existing.dataset.refs || "1") - 1;
					if (refs > 0) {
						existing.dataset.refs = String(refs);
						return;
					}
					existing.remove();
					for (const root of shadowRoots(document)) root.getElementById(id)?.remove();
				}, { id: "vault-screenshot-mask", css: ${JSON.stringify(MASK_STYLE)}, operation })
				.catch(() => undefined);
};
const masked = async (capture) => {
	await vaultMask("add");
	try {
		return await capture();
	} finally {
		await vaultMask("remove");
	}
};
`;

export const MASK_ADD_SCRIPT = `${VAULT_MASK}
await vaultMask("add");
return { done: true };
`;

export const MASK_REMOVE_SCRIPT = `${VAULT_MASK}
await vaultMask("remove");
return { done: true };
`;

export const IMAGE_SCRIPT = `${VAULT_MASK}
const encode = (bytes, mediaType) => ({ found: true, status: 200, mediaType, data: bytes.toString("base64") });
if (input.source === "full_page") {
	const size = await page.evaluate(() => ({
		width: document.documentElement.scrollWidth,
		height: document.documentElement.scrollHeight,
	}));
	const width = Math.max(1, Math.min(size.width, input.maxSide - 1));
	const height = Math.max(1, Math.min(size.height, input.maxSide - width));
	const clip = { x: 0, y: 0, width, height };
	const shot = await masked(() => page.screenshot({ fullPage: true, type: "jpeg", quality: 80, clip }));
	return encode(shot, "image/jpeg");
}
await page.ariaSnapshot({ mode: "ai", timeout: 10000 });
const target = page.locator("aria-ref=" + input.ref);
if ((await target.count()) === 0) return { found: false };
if (input.source === "element")
	return encode(await masked(() => target.screenshot({ type: "png", timeout: 5000 })), "image/png");
const source = await target.evaluate((node) => {
	const image = node instanceof HTMLImageElement ? node : node.querySelector("img");
	return image === null ? null : image.currentSrc || image.src;
});
if (source === null || !/^https?:/.test(source)) return { found: true, image: false };
const response = await context.request.get(source, { timeout: 15000 });
const body = await response.body();
return {
	found: true,
	status: response.status(),
	mediaType: (response.headers()["content-type"] ?? "").split(";")[0].trim().toLowerCase(),
	data: body.toString("base64"),
};
`;
