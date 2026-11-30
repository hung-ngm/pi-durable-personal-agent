import { fakeHost } from "./hosts";

export type FakeBrowser = {
	id: string;
	profileId: string;
	writer: boolean;
	deleted: boolean;
	retained?: boolean;
};

export const PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

export type ComputerCall = { sessionId: string; op: string; body: Record<string, unknown> };

export function fakeKernel() {
	const profiles = new Map<string, string>();
	const browsers = new Map<string, FakeBrowser>();
	const scripts: { sessionId: string; code: string }[] = [];
	const computer: ComputerCall[] = [];
	let clipboard = "";
	let run: (code: string) => unknown = () => ({ value: 1, url: "https://example.com/" });
	let created = 0;
	let screenshotStatus = 200;
	const json = (body: unknown, status = 200) =>
		Response.json(body, { status, headers: { "x-has-more": "false" } });
	const view = (browser: FakeBrowser) => ({
		session_id: browser.id,
		profile: { id: browser.profileId },
		profile_save_changes: browser.writer,
		deleted_at: browser.deleted ? "2026-11-27T00:00:00Z" : null,
		cdp_ws_url: "",
		created_at: "2026-11-27T00:00:00Z",
	});
	const host = fakeHost("api.onkernel.com", ({ url, method, json: body }) => {
		const parts = url.pathname.split("/").filter(Boolean);
		const input = (body ?? {}) as Record<string, unknown>;
		if (parts[0] === "profiles") {
			if (method === "POST") {
				const name = String(input.name);
				profiles.set(name, `profile-${profiles.size + 1}`);
				return json({ id: profiles.get(name), name });
			}
			const id = profiles.get(parts[1] ?? "");
			return id === undefined ? json({ message: "not found" }, 404) : json({ id, name: parts[1] });
		}
		if (parts[0] !== "browsers") return json({ message: "unknown" }, 404);
		if (parts.length === 1 && method === "POST") {
			created += 1;
			const profile = input.profile as { id: string; save_changes: boolean };
			const browser = {
				id: `kb${created}`,
				profileId: profile.id,
				writer: profile.save_changes,
				deleted: false,
			};
			browsers.set(browser.id, browser);
			return json(view(browser));
		}
		if (parts.length === 1 && method === "GET")
			return json([...browsers.values()].filter((browser) => !browser.deleted).map(view));
		const browser = browsers.get(parts[1] ?? "");
		if (browser?.retained === true && parts.length === 2 && method === "GET") return json(view(browser));
		if (browser === undefined || browser.deleted) return json({ message: "not found" }, 404);
		if (parts[2] === "playwright") {
			scripts.push({ sessionId: browser.id, code: String(input.code) });
			return json({ success: true, result: run(String(input.code)) });
		}
		if (parts[2] === "computer") {
			const op = parts.slice(3).join("/");
			computer.push({ sessionId: browser.id, op, body: input });
			if (op === "screenshot" && screenshotStatus !== 200)
				return json({ message: "screenshot failed" }, screenshotStatus);
			if (op === "screenshot")
				return new Response(
					Uint8Array.from(atob(PNG_BASE64), (char) => char.charCodeAt(0)),
					{
						headers: { "Content-Type": "image/png" },
					},
				);
			if (op === "clipboard/read") return json({ text: clipboard });
			if (op === "clipboard/write") clipboard = String(input.text);
			if (op === "get_mouse_position") return json({ x: 12, y: 34 });
			return new Response(null, { status: 204 });
		}
		if (parts[2] === "live_view")
			return json({ url: `https://live.onkernel.test/${browser.id}?token=secret`, scope: "control" });
		if (method === "DELETE") {
			browser.deleted = true;
			return new Response(null, { status: 204 });
		}
		return json(view(browser));
	});
	return {
		...host,
		browsers,
		scripts,
		computer,
		active: () => [...browsers.values()].filter((browser) => !browser.deleted),
		onExecute(handler: (code: string) => unknown) {
			run = handler;
		},
		failScreenshots(status: number) {
			screenshotStatus = status;
		},
	};
}
