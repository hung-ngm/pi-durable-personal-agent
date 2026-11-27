---
name: verify-routine-lifecycle
description: "Model-check the routine run lifecycle of pi-durable-personal-agent (claimRunsToStart, #admit, markStarted, recordOutcome, the alarm and the cron watchdog) against a TLA+ model that covers every interleaving and eviction. Use when a change touches src/agent/routines/routines.ts, src/agent/alarm.ts, the alarm or routine methods of src/agent/user-agent.ts, the answer phase of src/agent/reply.ts, the routine tools, or when sync.ts fails in `bun run check`."
---

# Verify the routine lifecycle

A routine run is claimed, handed to a reply task, marked started, and given an outcome. The Durable Object can be evicted between any two of those steps, and the alarm and the 5-minute cron watchdog can run the same code at once. Tests cover the orders someone wrote. The model in `model/RoutineRuns.tla` covers every order within its bounds.

All paths below are relative to the repo root.

## Does my change touch this?

Run this. It needs no Java.

```bash
bun .claude/skills/verify-routine-lifecycle/sync.ts
```

Exit 0 means the covered code is byte-for-byte what the model was last confirmed against. Exit 1 names each changed function and the model actions that describe it. Then follow "Update the model for an intended change". Never run `--update` just to make it pass.

`covered.json` holds the coverage record: one entry per file or function, its hash, the model actions, and `syncCommit`, the commit the working tree sat on when the model was last confirmed.

## Run the check

```bash
.claude/skills/verify-routine-lifecycle/check
```

It needs Java 11 or later and TLC. It reads the jar from `$TLA2TOOLS_JAR` and falls back to `~/.local/share/tla/tla2tools.jar`. A full run takes about 12 seconds on an 8-core laptop. Add `--mutants` to also prove that each property can still fail (about 1 second more). Name configs to run only those, such as `check holds-eviction`.

| Line | Meaning | What to do |
|---|---|---|
| `PASS holds-*` | Every property in that config holds. | Nothing. |
| `KNOWN finding-*` | A recorded finding still reproduces. | Nothing, unless your change was meant to fix it. |
| `FAIL holds-*` | A property that held is now violated. | Read the counterexample file it prints. See the next section. |
| `STALE finding-*` | A recorded finding no longer reproduces. | Move the property into `holds-concurrency.cfg` and `holds-eviction.cfg`, delete the finding config, and update Known findings. |
| `STALE mutant-*` | A broken variant no longer violates its property, so that property can no longer fail. | Fix the property or the variant before you trust a pass. |

Exit 0 means only PASS and KNOWN lines. Exit 1 means a FAIL. Exit 2 means a STALE. Exit 3 means Java or the jar is missing.

Read a counterexample with the pstack `/statechart` skill. It tells each violation as its shortest path in plain words.

## Properties

| Property | Plain sentence | Harm when it breaks |
|---|---|---|
| `AtMostOneTaskPerRun` | A scheduled run starts at most one reply task. | The owner gets the same reminder twice, and a routine that sends or buys something does it twice. |
| `NoTaskForDeletedRoutine` | No task starts for a routine that is already deleted. | The owner deletes a routine and it still runs once. |
| `SkipNeverStartsLate` | Under the skip rule, a task starts within `MISSED_AFTER_MS` of its slot. | A run the owner asked to skip fires hours late. |
| `FailureCountedOnce` | `failures` never exceeds the number of failed runs. | A routine is paused before ten real failures. |
| `OutcomeNeverChanges` | A succeeded or failed run keeps that outcome. | A late or replayed task rewrites history and resets or inflates the failure count. |
| `ActiveHasLaterRun` | An active routine has a next run later than the write that set it. A done routine has none. | The routine fires again at once in a loop, or never again. |
| `ClaimFollowsMissedRule` | A run is claimed within the window, or it is the latest slot of a run_once routine. One claim makes at most one run for a routine. | Missed runs replay in a burst after downtime, or skip is ignored. |
| `ArmedWhenIdle` | With no handler in flight, the alarm is set no later than the next due routine. | A routine waits for the cron watchdog and can miss its window. |
| `ClaimedRunGetsTask` | A claimed run gets a task or is deleted, as long as the cron keeps firing. | A reminder is lost after an eviction. |
| `DueRoutineGetsClaimed` | A due active routine is claimed, as long as the cron keeps firing. | A routine is stranded as due forever. |

## Known findings

The current code breaks two properties. They are recorded, not fixed. Do not weaken a property to hide one.

1. **`NoTaskForDeletedRoutine`.** Model only.
   1. `claimRunsToStart` returns a run. `#routineConversation` reads the routine with `conversationOf` and finds it stored.
   2. `delete_routine` runs `deleteRoutine` before `#admit`. The routine row and its `routine_runs` rows go.
   3. `#admit` starts the task. `markStarted` changes nothing.
   `#routineConversation` skips a run whose routine is already gone, so only a delete that lands between that read and `#admit` gets through. The routine row and the Pi commit are two stores, so one transaction cannot cover both.
2. **`SkipNeverStartsLate`.** Model only.
   1. A skip routine comes due and `claimRunsToStart` inserts the run as `claimed`.
   2. The Durable Object is evicted before `#admit`.
   3. It stays down past `MISSED_AFTER_MS`. On the next alarm, `claimRunsToStart` returns every `claimed` row whatever its age, and `#admit` starts the task late.

Fixed: `AtMostOneTaskPerRun` failed until a handler took the routine's conversation from the row at the moment of use. Before that, each handler trusted the conversation id in its claimed list, and two handlers, or one handler after an eviction, admitted the same run on two conversations. `test/routines.test.ts` holds the case "starts one task when the alarm and the cron watchdog overlap".

## A real bug or a modelling error?

A counterexample is a list of model actions. Replay it against the code, one step per action, with the coverage table.

- Every step is something the code can do, and the end state is the harm in the Properties table: a real bug. Report it with the steps in the code's words. Do not change the property. Change product code only when the task asks for it.
- A step is impossible in the code: a modelling error. Typical causes are a model step that splits what one `db.transaction` or one `conversation.commit` does, a guard the code has and the model lacks, or an interleaving at an await that never yields. Fix the model, rerun, and say what you changed.

Replay with `runInDurableObject`, `evictDurableObject`, `runDurableObjectAlarm` and `travel` as in `test/routines.test.ts`.

## A covered unit changed, but no model action did

A new deps field in `#open`, a log line, or a rename can change a covered unit's hash without changing what the model describes.

1. Quote the changed lines and say why no action in the coverage table covers them.
2. Run `check --mutants`.
3. Run `bun .claude/skills/verify-routine-lifecycle/sync.ts --update`.
4. Run `bun run check`, then commit.

Never move code out of a covered unit, or widen a lint exception, to get past `sync.ts`. That holds for a spike too.

## Update the model for an intended change

1. Read the diff of each unit `sync.ts` named. Find its actions in the coverage table.
2. Change those actions in `model/RoutineRuns.tla` to say what the code now does. Keep one indivisible code step as one action. Keep the names the code uses. The `.tla` holds no comments. The mapping lives here.
3. If a function moved or was renamed, fix its `file` and `symbol` in `covered.json`. Add an entry for new code the model now describes.
4. Run `check --mutants`. A `FAIL holds-*` means the change breaks a promise. Stop and report it.
5. A new promise needs a property, a row in the Properties table, and a `mutant-<Variant>-<Property>.cfg` that shows it failing. Add the variant as one `IF Variant = "..."` branch in the action it breaks.
6. Only when the model describes the code at this commit, run `bun .claude/skills/verify-routine-lifecycle/sync.ts --update`, and update this file's tables. Commit the code, the model, `covered.json` and this file together.

Config names are the contract with `check`: `holds-<name>.cfg` must pass, `finding-<Property>.cfg` and `mutant-<Variant>-<Property>.cfg` must violate the property after the last dash.

## Coverage record

| Model action or operator | Code |
|---|---|
| `CreateRoutine` | `create_routine` in `routineTools`, `src/agent/tools/routines.ts`; `createRoutine`, `src/agent/routines/routines.ts` |
| `DeleteRoutine` | `delete_routine` in `routineTools`; `deleteRoutine`; `ON DELETE CASCADE` on `routine_runs` in `INITIAL_TABLES`, `src/agent/db.ts` |
| `RoutinesChanged` | `deps.routinesChanged()`, wired to `#arm()` in `UserAgent.#open` |
| `Alarm(h)` | `UserAgent.alarm` up to and including `#arm({ beforeWork: true })`. `h = "alarm"` is the Durable Object alarm. `h = "cron"` is `scheduled` in `src/worker.ts` calling `runAlarmIfLost` |
| `ClaimRunsToStart` | `claimRunsToStart`, one `db.transaction` |
| `ScheduledAtToStart`, `NextRun`, `LatestRun` | `scheduledAtToStart` in `routines.ts`; `nextRun` and `latestRun` in `src/agent/routines/timing.ts` for the once and interval kinds |
| `OwnerChat` | `UserAgent.#ownerChat`, the D1 read where another handler can enter |
| `RoutineConversation`, `ConversationOf`, `Skip` | `UserAgent.#routineConversation` up to `harness.createConversation`, with `conversationOf` as the read. `Skip` is the `continue` in `#startDueRuns` when the routine is gone |
| `KeepFirstConversation` | `keepFirstConversation`, one `db.transaction`, and the adoption of the kept conversation in `#routineConversation` |
| `Admit` | `UserAgent.#admit`, one `conversation.commit`, with the `AdmittedInbound` doc as `admitted` |
| `MarkStarted` | `markStarted` |
| `Arm` | the closing `#arm()` in `UserAgent.alarm`; `nextAlarm` in `src/agent/alarm.ts`; `nextDueAt` as `NextDueAt` |
| `RecordOutcome` | the `routineSettled` call in the `answer` phase of `replyTask`, `src/agent/reply.ts`; `recordOutcome`, one `db.transaction`. The second call per task is a replay of the phase after a crash |
| `Evict` | eviction of the Durable Object: every in-memory handler and its list are lost, storage stays |
| `Open` | `UserAgent.#open` with `#retryOpenOnFailure` and the closing `#arm()` |
| `Tick` | wall-clock time passing, in units of `MISSED_AFTER_MS` |

## Bounds, assumptions, and what is not covered

A pass covers the model within these bounds, not the system.

- One routine. Time runs from 0 to 4 in units of `MISSED_AFTER_MS` (5 minutes). An interval routine repeats every 2 units. A routine pauses after 2 failures in a row, standing in for 10.
- `holds-eviction`: one handler, up to 2 evictions, time to 4. `holds-concurrency`: the alarm and the cron handler together, up to 1 eviction, time to 2. `holds-liveness`: one handler, 1 eviction, time to 3, with the cron firing again and again and the object reopening after each eviction.
- Handlers may interleave between any two actions.
- Time does not pass while a handler is in flight, so a late start in the model always comes from an eviction.
- Each `db.transaction` and each `conversation.commit` is one step. The model trusts SQLite and Pi for that.
- `harness.wake()` is left out. A heartbeat alarm only adds firings, which the cron handler already covers.

Not covered:

- Calendar timing, time zones and DST in `timing.ts`. The model has once and interval only.
- Two or more routines at once, and `min(next_run_at)` across them.
- The `ADMITTED_LIMIT` of 2,000 request ids, and a routine conversation that no longer exists.
- What the reply task does after `routineSettled`: the Telegram send, `outcome_unknown`, questions.
- A claimed run left behind by an eviction when no routine is active. `#open` can clear the alarm, so the run waits for the cron, up to 5 minutes. The liveness properties assume the cron.
- A later entry in `MIGRATIONS` that alters `routines` or `routine_runs`. `sync.ts` watches `INITIAL_TABLES` only.
