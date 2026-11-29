import { Button } from "@web/components/ui/button";
import { Field, FieldLabel } from "@web/components/ui/field";
import { Input } from "@web/components/ui/input";
import { Item, ItemActions, ItemContent, ItemGroup } from "@web/components/ui/item";
import { useId, useState } from "react";
import type { ProfileFact } from "../../../shared/contracts";
import { useBusy } from "../lib/busy";
import { sendJson } from "../lib/http";
import { EmptyList } from "../shell/page";
import type { Done } from "./types";

function FactItem({ fact, onChanged }: { fact: ProfileFact; onChanged: Done }) {
	const id = useId();
	const [text, setText] = useState<string>();
	const [busy, run] = useBusy();
	const remove = () => run(async () => onChanged(await sendJson("DELETE", `/api/memory/facts/${fact.id}`)));
	if (text === undefined)
		return (
			<Item variant="outline" size="sm" role="listitem">
				<ItemContent className="min-w-0">
					<p className="text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{fact.text}</p>
				</ItemContent>
				<ItemActions>
					<Button size="sm" variant="ghost" disabled={busy} onClick={() => setText(fact.text)}>
						Edit
					</Button>
					<Button size="sm" variant="ghost" disabled={busy} onClick={() => void remove()}>
						Delete
					</Button>
				</ItemActions>
			</Item>
		);
	const save = () =>
		run(async () => {
			const reply = await sendJson("PUT", `/api/memory/facts/${fact.id}`, { text });
			await onChanged(reply);
			if (reply.ok) setText(undefined);
		});
	return (
		<Item variant="outline" size="sm" role="listitem">
			<Field className="min-w-0 flex-1">
				<FieldLabel htmlFor={id} className="sr-only">
					Fact
				</FieldLabel>
				<Input id={id} value={text} onChange={(event) => setText(event.target.value)} />
			</Field>
			<ItemActions>
				<Button size="sm" disabled={busy} onClick={() => void save()}>
					Save
				</Button>
				<Button size="sm" variant="ghost" onClick={() => setText(undefined)}>
					Cancel
				</Button>
			</ItemActions>
		</Item>
	);
}

function AddFact({ onAdded }: { onAdded: Done }) {
	const id = useId();
	const [draft, setDraft] = useState(() => ({ text: "", key: crypto.randomUUID() }));
	const [busy, run] = useBusy();
	const add = () =>
		run(async () => {
			const reply = await sendJson("POST", "/api/memory/facts", { text: draft.text }, draft.key);
			await onAdded(reply);
			if (reply.ok) setDraft({ text: "", key: crypto.randomUUID() });
		});
	return (
		<Field orientation="horizontal">
			<FieldLabel htmlFor={id} className="sr-only">
				New fact
			</FieldLabel>
			<Input
				id={id}
				placeholder="A fact or preference"
				value={draft.text}
				onChange={(event) => setDraft({ text: event.target.value, key: crypto.randomUUID() })}
			/>
			<Button disabled={busy || draft.text.trim() === ""} onClick={() => void add()}>
				Add
			</Button>
		</Field>
	);
}

export function ProfileList({ facts, onChanged }: { facts: ProfileFact[]; onChanged: Done }) {
	return (
		<>
			{facts.length === 0 ? (
				<EmptyList>No facts yet. Add one, or tell the agent about yourself in chat.</EmptyList>
			) : (
				<ItemGroup>
					{facts.map((fact) => (
						<FactItem key={fact.id} fact={fact} onChanged={onChanged} />
					))}
				</ItemGroup>
			)}
			<AddFact onAdded={onChanged} />
		</>
	);
}
