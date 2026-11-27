import { type FormEvent, type KeyboardEvent, useState } from "react";
import { useStore } from "../lib/store";
import { chat } from "./store";
import { ChatLog } from "./thread";

export function ChatPage({ hidden }: { hidden: boolean }) {
	const { view, approvals, setups, outbox: waiting, cards } = useStore(chat);
	const [draft, setDraft] = useState("");

	const send = (event?: FormEvent) => {
		event?.preventDefault();
		const text = draft.trim();
		if (text === "") return;
		chat.sendText(text);
		setDraft("");
	};
	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) send();
		if (event.key === "Enter" && !event.shiftKey) event.preventDefault();
	};

	return (
		<>
			<ChatLog
				hidden={hidden}
				view={view}
				waiting={waiting}
				cards={cards}
				approvals={approvals}
				setups={setups}
			/>
			<form className="composer" onSubmit={send} hidden={hidden}>
				<textarea
					rows={1}
					value={draft}
					placeholder="Message"
					onChange={(event) => setDraft(event.target.value)}
					onKeyDown={onKeyDown}
				/>
				<button type="submit" disabled={draft.trim() === ""}>
					Send
				</button>
			</form>
		</>
	);
}
