import { describe, expect, it } from "vitest";
import type { BrowserCard } from "../src/agent/browser/tasks";
import { nextOpen, reduce, type Viewer, type ViewerEvent } from "../web/src/browser/viewer";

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
	it("mints a read-only view for watch and drops a mint for another task", () => {
		expect(run({ type: "open", taskId: "a", mode: "watch" })).toEqual({
			kind: "minting",
			taskId: "a",
			mode: "watch",
			full: false,
		});
		expect(
			run({ type: "open", taskId: "a", mode: "watch" }, { type: "minted", taskId: "a", url: URL_A }),
		).toMatchObject({ kind: "live", src: `${URL_A}&readOnly=true`, playing: false, toggles: false });
		expect(
			run({ type: "open", taskId: "a", mode: "watch" }, { type: "minted", taskId: "b", url: URL_A }).kind,
		).toBe("minting");
	});

	it("switches control in place when Kernel can toggle, and reloads the frame when it cannot", () => {
		const live: ViewerEvent[] = [
			{ type: "open", taskId: "a", mode: "watch" },
			{ type: "minted", taskId: "a", url: URL_A },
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
				{ type: "open", taskId: "a", mode: "control" },
				{ type: "minted", taskId: "a", url: URL_A },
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
				{ type: "open", taskId: "a", mode: "watch" },
				{ type: "mintFailed", taskId: "a", why: "This browser has closed." },
			),
		).toMatchObject({ kind: "lost", why: "This browser has closed." });
	});

	it("keeps full screen when the same task reopens and drops it for another task", () => {
		const full: ViewerEvent[] = [
			{ type: "open", taskId: "a", mode: "watch" },
			{ type: "full", full: true },
		];
		expect(run(...full, { type: "open", taskId: "a", mode: "watch" })).toMatchObject({ full: true });
		expect(run(...full, { type: "open", taskId: "b", mode: "watch" })).toMatchObject({ full: false });
		expect(run(...full, { type: "close" })).toEqual({ kind: "closed" });
	});
});

describe("nextOpen", () => {
	it("pops a card when its browser opens or it starts waiting, closes a card that left, and keeps the rest", () => {
		expect(nextOpen([], [card("a", "working", false)], undefined)).toBe("keep");
		expect(nextOpen([card("a", "working", false)], [card("a", "working")], undefined)).toEqual({
			taskId: "a",
		});
		expect(nextOpen([], [card("a", "working")], undefined)).toEqual({ taskId: "a" });
		expect(nextOpen([card("a", "working")], [card("a", "waiting")], undefined)).toEqual({ taskId: "a" });
		expect(nextOpen([card("a", "working")], [card("a", "working")], undefined)).toBe("keep");
		expect(nextOpen([card("a", "waiting")], [card("a", "waiting")], "a")).toBe("keep");
		expect(nextOpen([card("a", "working")], [], "a")).toBe("close");
		expect(nextOpen([card("a", "working")], [card("a", "working"), card("b", "working")], "a")).toEqual({
			taskId: "b",
		});
	});
});
