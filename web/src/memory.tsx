import { useCallback, useEffect, useState } from "react";
import type { PersonalInfo } from "../../src/agent/memory/personal-info";
import type { ProfileFact } from "../../src/agent/memory/profile";
import type { Memory } from "../../src/agent/memory/recall";
import type {
	WorkstreamContent,
	WorkstreamRecord,
	WorkstreamStatus,
} from "../../src/agent/memory/workstreams";
import type { Routine } from "../../src/agent/routines/routines";

type MemoryData = Memory & { routines: Routine[] };

const LABELS: Record<keyof PersonalInfo, string> = {
	firstName: "First name",
	lastName: "Last name",
	email: "Email",
	phone: "Phone",
	dateOfBirth: "Date of birth (YYYY-MM-DD)",
	addressLine1: "Address line 1",
	addressLine2: "Address line 2",
	city: "City",
	region: "Region",
	postalCode: "Postal code",
	countryCode: "Country code",
};

const FIELDS = Object.keys(LABELS) as (keyof PersonalInfo)[];
const STATUSES: WorkstreamStatus[] = ["active", "waiting", "completed", "cancelled"];

const when = (at: number | null) => (at === null ? "no next run" : new Date(at).toLocaleString());

async function send(method: string, path: string, body?: unknown): Promise<string | undefined> {
	const response = await fetch(path, {
		method,
		headers: { "Content-Type": "application/json" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	if (response.ok) return undefined;
	const error = (await response.json().catch(() => null)) as { error?: string } | null;
	return error?.error ?? `Request failed (${response.status})`;
}

function PersonalInfoForm({ info, onSaved }: { info: PersonalInfo; onSaved: (error?: string) => void }) {
	const [draft, setDraft] = useState<Record<string, string>>({});
	const [dirty, setDirty] = useState(false);
	useEffect(() => {
		if (!dirty) setDraft(Object.fromEntries(FIELDS.map((name) => [name, info[name] ?? ""])));
	}, [info, dirty]);
	const save = async () => {
		const body = Object.fromEntries(FIELDS.map((name) => [name, draft[name]?.trim() || null]));
		const error = await send("PUT", "/api/memory/personal-info", body);
		if (error === undefined) setDirty(false);
		onSaved(error);
	};
	return (
		<div className="fields">
			{FIELDS.map((name) => (
				<label key={name}>
					<span className="muted">{LABELS[name]}</span>
					<input
						value={draft[name] ?? ""}
						onChange={(event) => {
							setDirty(true);
							setDraft({ ...draft, [name]: event.target.value });
						}}
					/>
				</label>
			))}
			<div className="actions">
				<button type="button" disabled={!dirty} onClick={save}>
					Save
				</button>
			</div>
		</div>
	);
}

function FactRow({ fact, onChanged }: { fact: ProfileFact; onChanged: (error?: string) => void }) {
	const [text, setText] = useState<string>();
	if (text === undefined)
		return (
			<div className="card">
				<p>{fact.text}</p>
				<div className="actions">
					<button type="button" className="quiet" onClick={() => setText(fact.text)}>
						Edit
					</button>
					<button
						type="button"
						className="quiet"
						onClick={async () => onChanged(await send("DELETE", `/api/memory/profile/${fact.id}`))}
					>
						Delete
					</button>
				</div>
			</div>
		);
	return (
		<div className="card">
			<input value={text} onChange={(event) => setText(event.target.value)} />
			<div className="actions">
				<button
					type="button"
					onClick={async () => {
						const error = await send("PUT", `/api/memory/profile/${fact.id}`, { text });
						if (error === undefined) setText(undefined);
						onChanged(error);
					}}
				>
					Save
				</button>
				<button type="button" className="quiet" onClick={() => setText(undefined)}>
					Cancel
				</button>
			</div>
		</div>
	);
}

function AddFact({ onAdded }: { onAdded: (error?: string) => void }) {
	const [text, setText] = useState("");
	return (
		<div className="card">
			<input
				placeholder="A fact or preference"
				value={text}
				onChange={(event) => setText(event.target.value)}
			/>
			<div className="actions">
				<button
					type="button"
					disabled={text.trim() === ""}
					onClick={async () => {
						const error = await send("POST", "/api/memory/profile", { text });
						if (error === undefined) setText("");
						onAdded(error);
					}}
				>
					Add
				</button>
			</div>
		</div>
	);
}

function WorkstreamCard({
	workstream,
	onChanged,
}: {
	workstream: WorkstreamRecord;
	onChanged: (error?: string) => void;
}) {
	const [draft, setDraft] = useState<WorkstreamContent>();
	const { content } = workstream;
	const path = `/api/memory/workstreams/${workstream.id}`;
	const operation = { expectedRevision: workstream.revision, operationId: crypto.randomUUID() };
	const finish = (error?: string) => {
		if (error === undefined) setDraft(undefined);
		onChanged(error);
	};
	if (draft === undefined)
		return (
			<div className="card">
				<p>
					{content.title} <span className="muted">· {content.status}</span>
				</p>
				<p className="muted">{content.objective}</p>
				{content.nextStep !== "" && <p className="muted">Next: {content.nextStep}</p>}
				{content.notes !== "" && <p className="muted">{content.notes}</p>}
				<div className="actions">
					<button type="button" className="quiet" onClick={() => setDraft(content)}>
						Edit
					</button>
					<button
						type="button"
						className="quiet"
						onClick={async () => finish(await send("DELETE", path, operation))}
					>
						Forget
					</button>
				</div>
			</div>
		);
	const field = (name: "title" | "objective" | "nextStep") => (
		<label>
			<span className="muted">
				{name === "nextStep" ? "Next step" : name[0]?.toUpperCase() + name.slice(1)}
			</span>
			<input value={draft[name]} onChange={(event) => setDraft({ ...draft, [name]: event.target.value })} />
		</label>
	);
	return (
		<div className="card fields">
			{field("title")}
			{field("objective")}
			<label>
				<span className="muted">Status</span>
				<select
					value={draft.status}
					onChange={(event) => setDraft({ ...draft, status: event.target.value as WorkstreamStatus })}
				>
					{STATUSES.map((status) => (
						<option key={status}>{status}</option>
					))}
				</select>
			</label>
			{field("nextStep")}
			<label>
				<span className="muted">Notes</span>
				<textarea
					rows={4}
					value={draft.notes}
					onChange={(event) => setDraft({ ...draft, notes: event.target.value })}
				/>
			</label>
			<div className="actions">
				<button
					type="button"
					onClick={async () => finish(await send("PUT", path, { ...operation, content: draft }))}
				>
					Save
				</button>
				<button type="button" className="quiet" onClick={() => setDraft(undefined)}>
					Cancel
				</button>
			</div>
		</div>
	);
}

export function MemoryPage() {
	const [data, setData] = useState<MemoryData>();
	const [error, setError] = useState<string>();

	const load = useCallback(async () => {
		const response = await fetch("/api/memory");
		if (response.ok) setData((await response.json()) as MemoryData);
	}, []);

	useEffect(() => {
		void load();
		const timer = setInterval(load, 5000);
		return () => clearInterval(timer);
	}, [load]);

	const changed = async (failure?: string) => {
		setError(failure);
		await load();
	};

	if (data === undefined) return <div className="page" />;
	return (
		<div className="page">
			{error && <p className="error">{error}</p>}
			<section>
				<h2>Personal Info</h2>
				<PersonalInfoForm info={data.personalInfo} onSaved={changed} />
			</section>
			<section>
				<h2>Profile ({data.profile.length} of 100)</h2>
				{data.profile.map((fact) => (
					<FactRow key={`${fact.id}:${fact.updatedAt}`} fact={fact} onChanged={changed} />
				))}
				<AddFact onAdded={changed} />
			</section>
			<section>
				<h2>Workstreams ({data.workstreams.length} of 100)</h2>
				{data.workstreams.length === 0 && <p className="empty">None yet.</p>}
				{data.workstreams.map((workstream) => (
					<WorkstreamCard
						key={`${workstream.id}:${workstream.revision}`}
						workstream={workstream}
						onChanged={changed}
					/>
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
