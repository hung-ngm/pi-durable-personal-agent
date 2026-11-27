import { useStore } from "../lib/store";
import { Composer } from "./composer";
import { chat } from "./store";
import { Thread } from "./thread";

export function ChatPage({ hidden }: { hidden: boolean }) {
	const { view, approvals, setups, outbox, cards } = useStore(chat);
	return (
		<div hidden={hidden} className="flex min-h-0 flex-1 flex-col">
			<Thread view={view} waiting={outbox} cards={cards} approvals={approvals} setups={setups} />
			<Composer />
		</div>
	);
}
