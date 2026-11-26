import { useState } from "react";
import type { BrowserTask } from "../../src/agent/browser/tasks";
import { useQuery } from "./store";

const POLL_MS = 3000;

async function post(path: string, taskId: string): Promise<Response> {
	return fetch(path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ taskId }),
	});
}

export function BrowserPage() {
	const [tasks, browser] = useQuery<BrowserTask[]>("/api/browser", { pollMs: POLL_MS });
	const load = browser.refresh;
	const [error, setError] = useState<string>();

	const takeOver = async (task: BrowserTask) => {
		setError(undefined);
		const tab = window.open("", "_blank");
		if (tab === null) {
			setError("Your browser blocked the new tab. Allow pop-ups for this site, then press Take over again.");
			return;
		}
		const response = await post("/api/browser/live-view", task.id);
		const body: { url?: string; error?: string } = await response.json().catch(() => ({}));
		if (response.ok && body.url !== undefined) {
			tab.opener = null;
			tab.location.href = body.url;
			return;
		}
		tab.close();
		setError(body.error ?? `Could not open the browser (${response.status}).`);
	};

	const stop = async (task: BrowserTask) => {
		setError(undefined);
		const response = await post("/api/browser/stop", task.id);
		if (!response.ok) setError(`Could not stop the task (${response.status}).`);
		await load();
	};

	const running = tasks?.filter((task) => task.status === "running") ?? [];
	return (
		<div className="page">
			{error && <p className="error">{error}</p>}
			<section>
				<h2>Browser tasks</h2>
				{tasks !== undefined && running.length === 0 && <p className="muted">No browser task is running.</p>}
				{running.map((task) => (
					<div className="card" key={task.id}>
						<p>{task.title}</p>
						<p className="muted">
							Started {new Date(task.startedAt).toLocaleTimeString()}
							{task.domains.length > 0 && ` on ${task.domains.join(", ")}`}
						</p>
						<div className="actions">
							<button type="button" onClick={() => takeOver(task)}>
								Take over
							</button>
							<button type="button" className="quiet" onClick={() => stop(task)}>
								Stop
							</button>
						</div>
					</div>
				))}
			</section>
		</div>
	);
}
