import { useCallback, useEffect, useState } from "react";
import type { Memory } from "../../src/agent/memory/memory";
import type { Routine } from "../../src/agent/routines/routines";

type Data = Memory & { routines: Routine[] };

const when = (at: number | null) => (at === null ? "no next run" : new Date(at).toLocaleString());

export function MemoryPage() {
	const [data, setData] = useState<Data>();

	const load = useCallback(async () => {
		const response = await fetch("/api/memory");
		if (response.ok) setData((await response.json()) as Data);
	}, []);

	useEffect(() => {
		void load();
		const timer = setInterval(load, 5000);
		return () => clearInterval(timer);
	}, [load]);

	if (data === undefined) return <div className="page" />;
	return (
		<div className="page">
			<section>
				<h2>Profile</h2>
				<p className="prose">{data.profile === "" ? "Nothing yet." : data.profile}</p>
			</section>
			<section>
				<h2>Workstreams ({data.workstreams.length} of 100)</h2>
				{data.workstreams.length === 0 && <p className="empty">None yet.</p>}
				{data.workstreams.map((workstream) => (
					<div key={workstream.id} className="card">
						<p>{workstream.title}</p>
						<p className="muted">{workstream.notes}</p>
					</div>
				))}
			</section>
			<section>
				<h2>Routines</h2>
				{data.routines.length === 0 && <p className="empty">Ask the agent for a reminder or a routine.</p>}
				{data.routines.map((routine) => (
					<div key={routine.id} className="card">
						<p>
							{routine.title} <span className="muted">· {routine.status}</span>
						</p>
						<p className="muted">
							{routine.instruction} · {when(routine.nextRunAt)}
							{routine.failures > 0 && ` · ${routine.failures} failed in a row`}
						</p>
					</div>
				))}
			</section>
		</div>
	);
}
