import type { JsonValue } from "@earendil-works/chord/json";
import { defineSignal } from "@earendil-works/pi-durable";
import { int, lit, obj, oneOf, opt, type Static, str, union } from "@earendil-works/pi-schema";
import type { Routine, Timing } from "../../../../shared/contracts";
import type { Db } from "../../core/db";
import type { SendOutcome } from "../../core/reply";
import { appTool, text } from "../../core/tools";
import { closeQuestion, openQuestion, QUESTION_TTL_MS } from "./questions";
import { createRoutine, deleteRoutine, listRoutines, resumeRoutine } from "./routines";
import { validTimeZone } from "./timing";

export const Answer = defineSignal({ name: "app.answer", version: 1, schema: obj({ text: str() }) });

const AskParameters = obj({ question: str() });

const TimingSchema = union([
	obj({ kind: lit("once"), at: str({ description: "ISO 8601 date and time with a UTC offset." }) }),
	obj({
		kind: lit("interval"),
		every_minutes: int({ minimum: 1, maximum: 525_600 }),
		starting_at: opt(str({ description: "ISO 8601 with offset. Default: now." })),
	}),
	obj({
		kind: lit("calendar"),
		repeat: oneOf(["daily", "weekdays", "weekly"]),
		time: str({ pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$", description: "24-hour local time, HH:MM." }),
		tz: str({ description: "IANA time zone of the owner, such as Asia/Ho_Chi_Minh." }),
		weekday: opt(
			int({ minimum: 0, maximum: 6, description: "0 is Sunday. Required when repeat is weekly." }),
		),
	}),
]);

type TimingInput = Static<typeof TimingSchema>;

function parseTiming(input: TimingInput, now: number): Timing | string {
	const instant = (iso: string) => (/(?:[zZ]|[+-]\d\d:?\d\d)$/.test(iso) ? Date.parse(iso) : Number.NaN);
	switch (input.kind) {
		case "once": {
			const at = instant(input.at);
			if (Number.isNaN(at)) return "`at` must be an ISO 8601 time with a UTC offset.";
			if (at <= now) return "`at` is in the past.";
			return { kind: "once", at };
		}
		case "interval": {
			const anchoredAt = input.starting_at === undefined ? now : instant(input.starting_at);
			if (Number.isNaN(anchoredAt)) return "`starting_at` must be an ISO 8601 time with a UTC offset.";
			return { kind: "interval", anchoredAt, everyMinutes: input.every_minutes };
		}
		case "calendar": {
			if (!validTimeZone(input.tz)) return `${input.tz} is not an IANA time zone.`;
			if (input.repeat !== "weekly")
				return { kind: "calendar", repeat: input.repeat, time: input.time, tz: input.tz };
			if (input.weekday === undefined) return "A weekly routine needs a weekday.";
			return { kind: "calendar", repeat: "weekly", weekday: input.weekday, time: input.time, tz: input.tz };
		}
	}
}

export function describeRoutine(routine: Routine): string {
	const next =
		routine.nextRunAt === null ? "no next run" : `next run ${new Date(routine.nextRunAt).toISOString()}`;
	return `[${routine.id}] ${routine.title} (${routine.status}, ${next}): ${routine.instruction}`;
}

export type RoutineToolDeps = {
	db: Db;
	now(): number;
	routinesChanged(): Promise<void>;
	sendToOwner(key: string, text: string): Promise<SendOutcome>;
};

export function routineTools(deps: RoutineToolDeps) {
	return [
		appTool({
			name: "create_routine",
			modes: ["chat"],
			risk: "audit",
			description:
				"Schedule a reminder or a routine. Each run is a new turn in the routine's own conversation, where you follow `instruction`; your final reply in that run is sent to the owner on Telegram. For a reminder, make the instruction 'Remind the owner to ...'. For wall-clock recurrence use calendar timing with the owner's time zone.",
			parameters: obj({
				title: str({ maxLength: 120 }),
				instruction: str({ description: "What to do on each run, written to yourself." }),
				timing: TimingSchema,
				missed_run: opt(
					oneOf(["skip", "run_once"], {
						description:
							"What to do with runs missed during downtime: skip them, or run once for the latest. Default run_once.",
					}),
				),
			}),
			async execute(args, api, context) {
				const checkedAt = await api.memo("checkedAt", deps.now(), context);
				const timing = parseTiming(args.timing, checkedAt);
				if (typeof timing === "string") return text(timing, true);
				const id = await api.memo("routine", crypto.randomUUID().slice(0, 8), context);
				const routine = await createRoutine(
					deps.db,
					{
						id,
						title: args.title,
						instruction: args.instruction,
						timing,
						missed: args.missed_run ?? "run_once",
					},
					deps.now(),
				);
				await deps.routinesChanged();
				return text(`Scheduled. ${describeRoutine(routine)}`);
			},
		}),
		appTool({
			name: "list_routines",
			modes: ["chat", "routine"],
			risk: "none",
			description: "List the owner's reminders and routines.",
			parameters: obj({}),
			async execute() {
				const routines = await listRoutines(deps.db);
				return text(routines.length === 0 ? "No routines." : routines.map(describeRoutine).join("\n"));
			},
		}),
		appTool({
			name: "delete_routine",
			modes: ["chat"],
			risk: "audit",
			description: "Delete a reminder or routine by id.",
			parameters: obj({ id: str() }),
			async execute({ id }) {
				const deleted = await deleteRoutine(deps.db, id);
				await deps.routinesChanged();
				return deleted ? text(`Deleted ${id}.`) : text(`There is no routine ${id}.`, true);
			},
		}),
		appTool({
			name: "resume_routine",
			modes: ["chat"],
			risk: "audit",
			description:
				"Resume a routine that paused after failing ten runs in a row. It clears the failure count and runs from its next slot.",
			parameters: obj({ id: str() }),
			async execute({ id }) {
				const routine = await resumeRoutine(deps.db, id, deps.now());
				await deps.routinesChanged();
				return routine === undefined
					? text(`There is no paused routine ${id}.`, true)
					: text(`Resumed. ${describeRoutine(routine)}`);
			},
		}),
		appTool<typeof AskParameters, JsonValue, { questionId: string }>({
			name: "ask_user",
			modes: ["routine"],
			risk: "none",
			description: "Ask the owner a question on Telegram and wait up to an hour for the answer.",
			parameters: AskParameters,
			async execute({ question }, api, context) {
				if (api.checkpoint === undefined) {
					const questionId = await api.memo("question", crypto.randomUUID(), context);
					const askedAt = await api.memo("askedAt", deps.now(), context);
					const until = await api.memo("until", askedAt + QUESTION_TTL_MS, context);
					await openQuestion(deps.db, {
						id: questionId,
						taskId: api.taskId,
						text: question,
						askedAt,
						expiresAt: until,
					});
					const sent = await deps.sendToOwner(
						`ask_user:${questionId}`,
						`${question}\n\n(Reply here to answer. I will wait one hour.)`,
					);
					if (sent.kind !== "sent") {
						await closeQuestion(deps.db, questionId);
						return text(`Could not reach the owner: ${sent.reason}.`, true);
					}
					return { sleep: { signals: [Answer.key(questionId)], until, checkpoint: { questionId } } };
				}
				const { questionId } = api.checkpoint;
				await closeQuestion(deps.db, questionId);
				const state = await api.readSignal(Answer, questionId, context);
				if (state !== undefined && "value" in state) return text(`The owner answered: ${state.value.text}`);
				return text("The owner did not answer within an hour.", true);
			},
			async cancel(_args, api, context) {
				const questionId = await api.memo<string>("question", context);
				if (questionId !== undefined) await closeQuestion(deps.db, questionId);
			},
		}),
	];
}
