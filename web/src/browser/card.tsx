import { Alert, AlertDescription } from "@web/components/ui/alert";
import { Button } from "@web/components/ui/button";
import { ButtonGroup } from "@web/components/ui/button-group";
import { Card, CardContent, CardDescription, CardHeader } from "@web/components/ui/card";
import { TraceIcon, TraceLine, TraceTitle } from "@web/components/ui/trace";
import { cn } from "@web/lib/utils";
import { CircleAlertIcon, GlobeIcon } from "lucide-react";
import { useState } from "react";
import type { BrowserCard } from "../../../shared/contracts";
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
	const waiting = card.state === "waiting";

	const takeOver = () => {
		if (shown === undefined) void openViewer(card.id, "control");
		else setMode("control");
	};
	const stop = async () => {
		setStopError(undefined);
		const reply = await sendJson("POST", `/api/browser/tasks/${card.id}/stop`);
		if (!reply.ok) setStopError(`Could not stop the task (${reply.status}).`);
	};

	const notice = stopError && (
		<Alert variant="destructive">
			<CircleAlertIcon />
			<AlertDescription>{stopError}</AlertDescription>
		</Alert>
	);
	const actions = (
		<ButtonGroup className="flex-wrap">
			<ButtonGroup>
				{control ? (
					<>
						<Button size="sm" variant="outline" onClick={() => setMode("watch")}>
							Hand back
						</Button>
						<Button
							size="sm"
							variant="outline"
							onClick={() => {
								setMode("watch");
								chat.sendText("I'm done in the browser.");
							}}
						>
							Done
						</Button>
					</>
				) : (
					<Button size="sm" variant="outline" disabled={!card.browser} onClick={takeOver}>
						Take over
					</Button>
				)}
			</ButtonGroup>
			<ButtonGroup>
				{shown === undefined ? (
					<Button
						size="sm"
						variant="outline"
						disabled={!card.browser}
						onClick={() => void openViewer(card.id, "watch")}
					>
						Watch
					</Button>
				) : (
					<>
						<Button size="sm" variant="outline" onClick={() => setFull(!shown.full)}>
							{shown.full ? "Exit full screen" : "Full screen"}
						</Button>
						{!shown.full && (
							<Button size="sm" variant="outline" onClick={closeViewer}>
								Hide
							</Button>
						)}
					</>
				)}
			</ButtonGroup>
			<ButtonGroup>
				<Button size="sm" variant="outline" onClick={stop}>
					Stop
				</Button>
			</ButtonGroup>
		</ButtonGroup>
	);

	return (
		<section aria-label={`Browser task ${card.title}`}>
			<Card size="sm" className={cn(control && "ring-2 ring-foreground")}>
				<CardHeader>
					<TraceLine status={waiting ? "pending" : "running"}>
						<TraceIcon>
							<GlobeIcon />
						</TraceIcon>
						<TraceTitle className="text-foreground">{card.title}</TraceTitle>
					</TraceLine>
					<CardDescription>
						{waiting ? "Waiting for you" : <Working card={card} />}
						{control && " · You have control"}
					</CardDescription>
				</CardHeader>
				<CardContent className="flex flex-col gap-3">
					{shown === undefined ? (
						<>
							{notice}
							{actions}
						</>
					) : (
						<div
							ref={attachShell}
							className={cn(
								"flex flex-col gap-3",
								shown.full && "fixed inset-0 z-50 bg-background px-4 pt-3 pb-4",
							)}
						>
							<LiveView shown={shown} title={card.title} />
							{notice}
							{actions}
						</div>
					)}
				</CardContent>
			</Card>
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
		<div
			className={cn(
				"relative overflow-hidden rounded-lg bg-black",
				shown.full ? "min-h-0 flex-1" : "aspect-[16/10]",
			)}
		>
			{shown.kind === "live" && (
				<iframe
					ref={attachFrame}
					src={shown.src}
					title={`Live browser for ${title}`}
					allow="autoplay; clipboard-read; clipboard-write"
					className="block size-full border-0"
				/>
			)}
			{!(shown.kind === "live" && shown.playing) && (
				<div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-black text-sm text-neutral-200">
					{shown.kind === "lost" ? (
						<>
							<span>{shown.why}</span>
							<Button size="sm" variant="secondary" onClick={() => void openViewer(shown.taskId, shown.mode)}>
								Reconnect
							</Button>
						</>
					) : (
						<span>Connecting</span>
					)}
				</div>
			)}
		</div>
	);
}
