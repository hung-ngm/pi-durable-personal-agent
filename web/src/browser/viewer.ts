import type { BrowserCard } from "../../../shared/contracts";

export type Mode = "watch" | "control";
type Shown = { taskId: string; mode: Mode; full: boolean };
export type Viewer =
	| { kind: "closed" }
	| ({ kind: "minting"; seq: number } & Shown)
	| ({ kind: "live"; url: string; origin: string; src: string; playing: boolean; toggles: boolean } & Shown)
	| ({ kind: "lost"; why: string } & Shown);

export type KernelEvent = { type: string; capabilities: string[] };

export type ViewerEvent =
	| { type: "open"; taskId: string; mode: Mode; seq: number }
	| { type: "minted"; seq: number; url: string }
	| { type: "mintFailed"; seq: number; why: string }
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
				seq: event.seq,
				taskId: event.taskId,
				mode: event.mode,
				full: viewer.kind !== "closed" && viewer.taskId === event.taskId && viewer.full,
			};
		case "close":
			return { kind: "closed" };
		case "minted":
			if (viewer.kind !== "minting" || viewer.seq !== event.seq) return viewer;
			return {
				...viewer,
				kind: "live",
				url: event.url,
				origin: new URL(event.url).origin,
				src: viewUrl(event.url, viewer.mode),
				playing: false,
				toggles: false,
			};
		case "mintFailed":
			if (viewer.kind !== "minting" || viewer.seq !== event.seq) return viewer;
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
	before: BrowserCard[] | undefined,
	after: BrowserCard[],
	open: { taskId: string; mode: Mode } | undefined,
): { taskId: string } | "close" | "keep" {
	const openHasBrowser = after.some((card) => card.id === open?.taskId && card.browser);
	if (open?.mode === "control" && openHasBrowser) return "keep";
	const known = before && new Map(before.map((card) => [card.id, card]));
	const popped = after.findLast((card) => {
		if (!card.browser) return false;
		if (known === undefined) return card.state === "waiting";
		const was = known.get(card.id);
		return !was?.browser || (was.state === "working" && card.state === "waiting");
	});
	if (popped !== undefined && popped.id !== open?.taskId) return { taskId: popped.id };
	if (open !== undefined && !openHasBrowser) return "close";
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
