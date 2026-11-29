import { Badge } from "@web/components/ui/badge";
import { Button } from "@web/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@web/components/ui/field";
import { Input } from "@web/components/ui/input";
import {
	Item,
	ItemActions,
	ItemContent,
	ItemDescription,
	ItemGroup,
	ItemTitle,
} from "@web/components/ui/item";
import {
	Select,
	SelectContent,
	SelectGroup,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@web/components/ui/select";
import { Textarea } from "@web/components/ui/textarea";
import { useId, useState } from "react";
import type { WorkstreamContent, WorkstreamRecord, WorkstreamStatus } from "../../../shared/contracts";
import { useBusy } from "../lib/busy";
import { type Reply, sendJson } from "../lib/http";
import { EmptyList } from "../shell/page";
import type { Done } from "./types";

const STATUSES: WorkstreamStatus[] = ["active", "waiting", "completed", "cancelled"];
const STATUS_ITEMS = STATUSES.map((status) => ({ label: status, value: status }));

const TEXT_FIELDS = [
	{ key: "title", label: "Title" },
	{ key: "objective", label: "Objective" },
	{ key: "nextStep", label: "Next step" },
] as const;

export function statusVariant(status: string) {
	if (status === "active") return "default";
	if (status === "waiting" || status === "paused") return "secondary";
	return "outline";
}

function WorkstreamEditor({
	draft,
	busy,
	onChange,
	onSave,
	onCancel,
}: {
	draft: WorkstreamContent;
	busy: boolean;
	onChange: (next: WorkstreamContent) => void;
	onSave: () => void;
	onCancel: () => void;
}) {
	const id = useId();
	return (
		<FieldGroup className="gap-4">
			{TEXT_FIELDS.map(({ key, label }) => (
				<Field key={key}>
					<FieldLabel htmlFor={`${id}-${key}`}>{label}</FieldLabel>
					<Input
						id={`${id}-${key}`}
						value={draft[key]}
						onChange={(event) => onChange({ ...draft, [key]: event.target.value })}
					/>
				</Field>
			))}
			<Field>
				<FieldLabel htmlFor={`${id}-status`}>Status</FieldLabel>
				<Select
					items={STATUS_ITEMS}
					value={draft.status}
					onValueChange={(value) =>
						onChange({ ...draft, status: STATUSES.find((status) => status === value) ?? draft.status })
					}
				>
					<SelectTrigger id={`${id}-status`} className="w-full sm:w-48">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectGroup>
							{STATUS_ITEMS.map((item) => (
								<SelectItem key={item.value} value={item.value}>
									{item.label}
								</SelectItem>
							))}
						</SelectGroup>
					</SelectContent>
				</Select>
			</Field>
			<Field>
				<FieldLabel htmlFor={`${id}-notes`}>Notes</FieldLabel>
				<Textarea
					id={`${id}-notes`}
					rows={4}
					value={draft.notes}
					onChange={(event) => onChange({ ...draft, notes: event.target.value })}
				/>
			</Field>
			<Field orientation="horizontal">
				<Button disabled={busy} onClick={onSave}>
					Save
				</Button>
				<Button variant="outline" onClick={onCancel}>
					Cancel
				</Button>
			</Field>
		</FieldGroup>
	);
}

function WorkstreamItem({ workstream, onChanged }: { workstream: WorkstreamRecord; onChanged: Done }) {
	const [draft, setDraft] = useState<{ content: WorkstreamContent; revision: number; key: string }>();
	const [busy, run] = useBusy();
	const { content } = workstream;
	const path = `/api/memory/workstreams/${workstream.id}`;
	const finish = async (reply: Reply<unknown>) => {
		await onChanged(reply);
		if (reply.ok) setDraft(undefined);
	};
	if (draft !== undefined)
		return (
			<Item variant="outline" role="listitem">
				<WorkstreamEditor
					draft={draft.content}
					busy={busy}
					onChange={(content) => setDraft({ ...draft, content, key: crypto.randomUUID() })}
					onSave={() =>
						void run(async () =>
							finish(
								await sendJson(
									"PUT",
									path,
									{ expectedRevision: draft.revision, content: draft.content },
									draft.key,
								),
							),
						)
					}
					onCancel={() => setDraft(undefined)}
				/>
			</Item>
		);
	return (
		<Item variant="outline" role="listitem">
			<ItemContent className="min-w-0">
				<ItemTitle className="line-clamp-none">
					{content.title}
					<Badge variant={statusVariant(content.status)}>{content.status}</Badge>
				</ItemTitle>
				<ItemDescription className="line-clamp-none whitespace-pre-wrap">{content.objective}</ItemDescription>
				{content.nextStep !== "" && (
					<ItemDescription className="line-clamp-none">Next: {content.nextStep}</ItemDescription>
				)}
				{content.notes !== "" && (
					<ItemDescription className="line-clamp-none whitespace-pre-wrap">{content.notes}</ItemDescription>
				)}
			</ItemContent>
			<ItemActions className="basis-full justify-end">
				<Button
					size="sm"
					variant="ghost"
					disabled={busy}
					onClick={() => setDraft({ content, revision: workstream.revision, key: crypto.randomUUID() })}
				>
					Edit
				</Button>
				<Button
					size="sm"
					variant="ghost"
					disabled={busy}
					onClick={() =>
						void run(async () =>
							finish(await sendJson("DELETE", `${path}?expectedRevision=${workstream.revision}`)),
						)
					}
				>
					Forget
				</Button>
			</ItemActions>
		</Item>
	);
}

export function WorkstreamList({
	workstreams,
	onChanged,
}: {
	workstreams: WorkstreamRecord[];
	onChanged: Done;
}) {
	if (workstreams.length === 0) return <EmptyList>None yet.</EmptyList>;
	return (
		<ItemGroup>
			{workstreams.map((workstream) => (
				<WorkstreamItem key={workstream.id} workstream={workstream} onChanged={onChanged} />
			))}
		</ItemGroup>
	);
}
