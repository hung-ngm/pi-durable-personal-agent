import {
	InputGroup,
	InputGroupAddon,
	InputGroupButton,
	InputGroupTextarea,
} from "@web/components/ui/input-group";
import { ArrowUpIcon } from "lucide-react";
import { type FormEvent, type KeyboardEvent, useState } from "react";
import { MAX_TEXT } from "../../../shared/contracts";
import { chat } from "./store";

export function Composer() {
	const [draft, setDraft] = useState("");

	const send = (event: FormEvent) => {
		event.preventDefault();
		const text = draft.trim();
		if (text === "") return;
		chat.sendText(text);
		setDraft("");
	};
	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key !== "Enter" || event.shiftKey) return;
		if (event.nativeEvent.isComposing || event.keyCode === 229) return;
		event.preventDefault();
		event.currentTarget.form?.requestSubmit();
	};

	return (
		<form onSubmit={send} className="pt-2 pb-4">
			<InputGroup>
				<InputGroupTextarea
					rows={1}
					value={draft}
					placeholder="Message"
					aria-label="Message"
					maxLength={MAX_TEXT}
					className="max-h-48 min-h-10"
					onChange={(event) => setDraft(event.target.value)}
					onKeyDown={onKeyDown}
				/>
				<InputGroupAddon align="inline-end" className="self-end pb-1.5">
					<InputGroupButton type="submit" variant="default" size="icon-sm" disabled={draft.trim() === ""}>
						<ArrowUpIcon />
						<span className="sr-only">Send</span>
					</InputGroupButton>
				</InputGroupAddon>
			</InputGroup>
		</form>
	);
}
