import type { DomainExtension } from "#agent/core/extension";
import { routineForConversation } from "./routines";
import type { RoutineStartDeps } from "./start";
import { type RoutineToolDeps, routineTools } from "./tools";

export { questionAnsweredBy } from "./questions";
export { failStaleRuns, listRoutines, nextDueAt, recordOutcome } from "./routines";
export { startDueRuns } from "./start";
export { Answer } from "./tools";

export type RoutinesDeps = RoutineToolDeps & RoutineStartDeps;

const routineRules = (title: string | undefined) =>
	`This conversation runs ${title === undefined ? "a scheduled routine that the owner has since deleted" : `the owner's scheduled routine "${title}"`}. Nobody is watching it. Your final reply in each run is sent to the owner on Telegram, so make it the message itself. Use ask_user if you need the owner's input to continue.`;

export function routinesExtension(deps: RoutineToolDeps): DomainExtension {
	return {
		name: "routines",
		tools: routineTools(deps),
		sections: {
			routine: async ({ conversationId }) =>
				routineRules((await routineForConversation(deps.db, conversationId))?.title),
		},
	};
}
