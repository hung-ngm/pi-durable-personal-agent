import { useState } from "react";
import type { BrowserCard } from "../../../src/agent/browser/tasks";
import { chat } from "../chat/store";
import { sendJson } from "../lib/http";
import { clock, useStore } from "../lib/store";
import { attachFrame, attachShell, closeViewer, openViewer, setFull, setMode, viewer } from "./live-view";
import type { Viewer } from "./viewer";

type Shown = Exclude<Viewer, { kind: "closed" }>;

export function BrowserCardView({ card }: { card: BrowserCard }) {
	const current = useStore(viewer);
	const shown = current.kind !== "closed" && current.taskId === card.id ? current : undefined;
	const [stopError, setStopError] = useState<string>();
	const control = shown?.mode === "control";

	const takeOver = () => {
		if (shown === undefined) void openViewer(card.id, "control");
		else setMode("control");
	};
	const stop = async () => {
		setStopError(undefined);
		const reply = await sendJson("POST", "/api/browser/stop", { taskId: card.id });
		if (!reply.ok) setStopError(`Could not stop the task (${reply.status}).`);
	};

	const actions = (
		<div className="actions">
			{control ? (
				<>
					<button type="button" onClick={() => setMode("watch")}>
						Hand back
					</button>
					<button
						type="button"
						className="quiet"
						onClick={() => {
							setMode("watch");
							chat.sendText("I'm done in the browser.");
						}}
					>
						Done
					</button>
				</>
			) : (
				<button type="button" onClick={takeOver}>
					Take over
				</button>
			)}
			{shown === undefined ? (
				<button type="button" className="quiet" onClick={() => void openViewer(card.id, "watch")}>
					Watch
				</button>
			) : (
				<>
					<button type="button" className="quiet" onClick={() => setFull(!shown.full)}>
						{shown.full ? "Exit full screen" : "Full screen"}
					</button>
					{!shown.full && (
						<button type="button" className="quiet" onClick={closeViewer}>
							Hide
						</button>
					)}
				</>
			)}
			<button type="button" className="quiet" onClick={stop}>
				Stop
			</button>
		</div>
	);

	return (
		<section className={`card browser${control ? " control" : ""}`} aria-label={`Browser task ${card.title}`}>
			<p>{card.title}</p>
			<p className="muted">
				{card.state === "waiting" ? "Waiting for you" : <Working card={card} />}
				{control && " · You have control"}
			</p>
			{stopError && <p className="error">{stopError}</p>}
			{shown === undefined ? (
				actions
			) : (
				<div className={`browser-shell${shown.full ? " full" : ""}`} ref={attachShell}>
					<LiveView shown={shown} title={card.title} />
					{actions}
				</div>
			)}
		</section>
	);
}

function Working({ card }: { card: BrowserCard }) {
	const seconds = Math.max(0, Math.floor((useStore(clock) - card.startedAt) / 1000));
	const where = card.domains.length > 0 ? ` on ${card.domains.join(", ")}` : "";
	return `Working${where} · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function LiveView({ shown, title }: { shown: Shown; title: string }) {
	return (
		<div className="browser-view">
			{shown.kind === "live" && (
				<iframe
					ref={attachFrame}
					src={shown.src}
					title={`Live browser for ${title}`}
					allow="autoplay; clipboard-read; clipboard-write"
				/>
			)}
			{!(shown.kind === "live" && shown.playing) && (
				<div className="browser-status">
					{shown.kind === "lost" ? (
						<>
							<span>{shown.why}</span>
							<button type="button" onClick={() => void openViewer(shown.taskId, shown.mode)}>
								Reconnect
							</button>
						</>
					) : (
						<span>Connecting</span>
					)}
				</div>
			)}
		</div>
	);
}
