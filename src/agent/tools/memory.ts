import { defineTool } from "@earendil-works/pi-durable";
import { lit, obj, str, union } from "@earendil-works/pi-schema";
import type { AgentDeps } from "../harness";
import { type MemoryChange, propose } from "../memory/memory";
import { text } from "./result";

const ChangeSchema = union([
	obj({
		kind: lit("set_profile"),
		text: str({ description: "The whole new profile; it replaces the old one." }),
	}),
	obj({ kind: lit("add_workstream"), title: str({ maxLength: 120 }), notes: str() }),
	obj({ kind: lit("update_workstream"), id: str(), notes: str({ description: "The whole new notes." }) }),
	obj({ kind: lit("remove_workstream"), id: str() }),
]);

export function memoryTools(deps: AgentDeps) {
	return [
		defineTool({
			name: "propose_memory_change",
			description:
				"Propose a change to what you remember about the owner: their profile, or a workstream (a note about an ongoing effort). Nothing changes until the owner accepts it.",
			parameters: obj({
				change: ChangeSchema,
				reason: str({ description: "Why, in one sentence for the owner." }),
			}),
			async execute({ change, reason }, api, context) {
				const id = await api.memo("proposal", crypto.randomUUID().slice(0, 8), context);
				const result = await propose(deps.db, id, change as MemoryChange, reason, deps.now());
				if (result.status === "refused") return text(result.reason, true);
				return text(`Proposed as ${id}. The owner will accept or reject it on the Memory page.`);
			},
		}),
	];
}
