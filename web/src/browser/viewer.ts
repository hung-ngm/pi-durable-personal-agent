import type { BrowserCard } from "../../../src/agent/browser/tasks";

export type Mode = "watch" | "control";
type Shown = { taskId: string; mode: Mode; full: boolean };
export type Viewer =
	| { kind: "closed" }
	| ({ kind: "minting" } & Shown)
	| ({ kind: "live"; url: string; src: string; playing: boolean; toggles: boolean } & Shown)
	| ({ kind: "lost"; why: string } & Shown);

export type KernelEvent = { type: string; capabilities: string[] };

export type ViewerEvent =
	| { type: "open"; taskId: string; mode: Mode }
	| { type: "minted"; taskId: string; url: string }
	| { type: "mintFailed"; taskId: string; why: string }
	| { type: "kernel"; event: KernelEvent }
	| { type: "mode"; mode: Mode }
	| { type: "full"; full: boolean }
	| { type: "close" };

const LOST_EVENTS = new Set(["KERNEL_CONNECTION_FAILED", "KERNEL_CONNECTION_TIMEOUT", "KERNEL_PAUSED"]);

export function reduce(viewer: Viewer, event: ViewerEvent): Viewer {
	switch (event.type) {
		case "open":
			return {
				kind: "minting",
				taskId: event.taskId,
				mode: event.mode,
				full: viewer.kind !== "closed" && viewer.taskId === event.taskId && viewer.full,
			};
		case "close":
			return { kind: "closed" };
		case "minted":
			if (viewer.kind !== "minting" || viewer.taskId !== event.taskId) return viewer;
			return {
				...viewer,
				kind: "live",
				url: event.url,
				src: viewUrl(event.url, viewer.mode),
				playing: false,
				toggles: false,
			};
		case "mintFailed":
			if (viewer.kind !== "minting" || viewer.taskId !== event.taskId) return viewer;
			return { ...viewer, kind: "lost", why: event.why };
		case "kernel":
			if (viewer.kind !== "live") return viewer;
			if (event.event.type === "KERNEL_CONNECTED")
				return { ...viewer, toggles: event.event.capabilities.includes("setReadOnly") };
			if (event.event.type === "KERNEL_PLAYING") return { ...viewer, playing: true };
			if (LOST_EVENTS.has(event.event.type))
				return {
					kind: "lost",
					taskId: viewer.taskId,
					mode: viewer.mode,
					full: viewer.full,
					why: "The live view disconnected.",
				};
			return viewer;
		case "mode":
			if (viewer.kind === "closed" || viewer.mode === event.mode) return viewer;
			if (viewer.kind === "live" && !viewer.toggles)
				return { ...viewer, mode: event.mode, src: viewUrl(viewer.url, event.mode), playing: false };
			return { ...viewer, mode: event.mode };
		case "full":
			return viewer.kind === "closed" ? viewer : { ...viewer, full: event.full };
	}
}

export function nextOpen(
	before: BrowserCard[],
	after: BrowserCard[],
	openTaskId: string | undefined,
): { taskId: string } | "close" | "keep" {
	const known = new Map(before.map((card) => [card.id, card]));
	const popped = after.findLast((card) => {
		const was = known.get(card.id);
		if (!card.browser) return false;
		return !was?.browser || (was.state === "working" && card.state === "waiting");
	});
	if (popped !== undefined && popped.id !== openTaskId) return { taskId: popped.id };
	if (openTaskId !== undefined && !after.some((card) => card.id === openTaskId)) return "close";
	return "keep";
}

export function kernelEvent(data: unknown): KernelEvent | undefined {
	if (typeof data !== "object" || data === null || !("type" in data) || typeof data.type !== "string")
		return undefined;
	const capabilities =
		"capabilities" in data && Array.isArray(data.capabilities)
			? data.capabilities.filter((item): item is string => typeof item === "string")
			: [];
	return { type: data.type, capabilities };
}

function viewUrl(url: string, mode: Mode): string {
	const parsed = new URL(url);
	if (mode === "watch") parsed.searchParams.set("readOnly", "true");
	else parsed.searchParams.delete("readOnly");
	return parsed.toString();
}
