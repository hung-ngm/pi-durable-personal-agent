import type { BrowserCard } from "../../../src/agent/browser/tasks";
import { store } from "../lib/store";
import { kernelEvent, type Mode, nextOpen, reduce, type Viewer, type ViewerEvent } from "./viewer";

export const viewer = store<Viewer>({ kind: "closed" });
const dispatch = (event: ViewerEvent) => viewer.set(reduce(viewer.get(), event));
let frame: HTMLIFrameElement | null = null;
let shell: HTMLDivElement | null = null;

export async function openViewer(taskId: string, mode: Mode): Promise<void> {
	dispatch({ type: "open", taskId, mode });
	const response = await postTask("/api/browser/live-view", taskId);
	const body: { url?: string; error?: string } = await response.json().catch(() => ({}));
	if (body.url === undefined)
		dispatch({
			type: "mintFailed",
			taskId,
			why: body.error ?? `Could not open the browser (${response.status}).`,
		});
	else dispatch({ type: "minted", taskId, url: body.url });
}

export function setMode(mode: Mode): void {
	const current = viewer.get();
	dispatch({ type: "mode", mode });
	if (current.kind === "live" && current.toggles)
		frame?.contentWindow?.postMessage(
			{ type: "KERNEL_SET_READ_ONLY", readOnly: mode === "watch", requestId: crypto.randomUUID() },
			new URL(current.url).origin,
		);
	if (mode === "control") frame?.focus();
}

export function setFull(full: boolean): void {
	if (full) void shell?.requestFullscreen?.().catch(() => undefined);
	else if (document.fullscreenElement !== null) void document.exitFullscreen().catch(() => undefined);
	dispatch({ type: "full", full });
}

export function closeViewer(): void {
	if (document.fullscreenElement !== null) void document.exitFullscreen().catch(() => undefined);
	dispatch({ type: "close" });
}

export function syncCards(before: BrowserCard[], after: BrowserCard[]): void {
	const current = viewer.get();
	const next = nextOpen(before, after, current.kind === "closed" ? undefined : current.taskId);
	if (next === "close") closeViewer();
	else if (next !== "keep") void openViewer(next.taskId, "watch");
}

export function attachFrame(element: HTMLIFrameElement | null): (() => void) | undefined {
	if (element === null) return undefined;
	frame = element;
	const listen = (event: MessageEvent) => {
		if (event.source !== element.contentWindow) return;
		const parsed = kernelEvent(event.data);
		if (parsed !== undefined) dispatch({ type: "kernel", event: parsed });
	};
	window.addEventListener("message", listen);
	return () => {
		window.removeEventListener("message", listen);
		if (frame === element) frame = null;
	};
}

export function attachShell(element: HTMLDivElement | null): (() => void) | undefined {
	if (element === null) return undefined;
	shell = element;
	const leave = () => {
		if (document.fullscreenElement === null) dispatch({ type: "full", full: false });
	};
	const onKey = (event: KeyboardEvent) => {
		if (event.key === "Escape") dispatch({ type: "full", full: false });
	};
	document.addEventListener("fullscreenchange", leave);
	document.addEventListener("keydown", onKey);
	return () => {
		document.removeEventListener("fullscreenchange", leave);
		document.removeEventListener("keydown", onKey);
		if (shell === element) shell = null;
	};
}

export function postTask(path: string, taskId: string): Promise<Response> {
	return fetch(path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ taskId }),
	});
}
