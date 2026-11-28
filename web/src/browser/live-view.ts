import type { BrowserCard } from "../../../shared/contracts";
import { sendJson } from "../lib/http";
import { store } from "../lib/store";
import { kernelEvent, type Mode, nextOpen, reduce, type Viewer, type ViewerEvent } from "./viewer";

export const viewer = store<Viewer>({ kind: "closed" });
const dispatch = (event: ViewerEvent) => viewer.set(reduce(viewer.get(), event));
let frame: HTMLIFrameElement | null = null;
let shell: HTMLDivElement | null = null;
let mints = 0;

export async function openViewer(taskId: string, mode: Mode): Promise<void> {
	const seq = ++mints;
	dispatch({ type: "open", taskId, mode, seq });
	const reply = await sendJson<{ url?: string }>("POST", `/api/browser/tasks/${taskId}/live-view`);
	const url = reply.ok ? reply.body?.url : undefined;
	if (url === undefined)
		dispatch({
			type: "mintFailed",
			seq,
			why: (reply.ok ? undefined : reply.error) ?? `Could not open the browser (${reply.status}).`,
		});
	else dispatch({ type: "minted", seq, url });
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
	const next = nextOpen(before, after, current.kind === "closed" ? undefined : current);
	if (next === "close") closeViewer();
	else if (next !== "keep") void openViewer(next.taskId, "watch");
}

export function attachFrame(element: HTMLIFrameElement | null): (() => void) | undefined {
	if (element === null) return undefined;
	frame = element;
	const listen = (event: MessageEvent) => {
		const current = viewer.get();
		if (event.source !== element.contentWindow || current.kind !== "live") return;
		if (event.origin !== new URL(current.url).origin) return;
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
