---- MODULE RoutineRuns ----
EXTENDS Integers, FiniteSets

CONSTANTS
    Routines,
    Handlers,
    MaxTime,
    MISSED_AFTER,
    EVERY,
    PAUSE_AFTER_FAILURES_IN_A_ROW,
    MaxEvictions,
    Variant

VARIABLES
    now,
    up,
    evictions,
    routines,
    runs,
    claimedAt,
    admitted,
    tasks,
    conversations,
    pc,
    claimed,
    run,
    alarm,
    routinesChanged

vars == <<now, up, evictions, routines, runs, claimedAt, admitted, tasks, conversations, pc, claimed, run,
          alarm, routinesChanged>>

NoTime == -1
NoConversation == 0
Time == 0..MaxTime
RunKeys == Routines \X Time
NoRun == [routineId |-> "", scheduledAt |-> NoTime, conversationId |-> NoConversation]

Absent ==
    [status |-> "absent", kind |-> "once", anchor |-> 0, missed |-> "skip", nextRunAt |-> NoTime,
     failures |-> 0, conversationId |-> NoConversation, setAt |-> 0]

Deleted(missed) == [Absent EXCEPT !.status = "deleted", !.missed = missed]

Stored(r) == routines[r].status \in {"active", "paused", "done"}

NextRun(rt, after) ==
    IF rt.kind = "once"
    THEN IF rt.anchor > after THEN rt.anchor ELSE NoTime
    ELSE IF rt.anchor > after
         THEN rt.anchor
         ELSE rt.anchor + (((after - rt.anchor) \div EVERY) + 1) * EVERY

LatestRun(rt, at) ==
    IF rt.kind = "once"
    THEN IF rt.anchor <= at THEN rt.anchor ELSE NoTime
    ELSE IF rt.anchor > at THEN NoTime ELSE rt.anchor + ((at - rt.anchor) \div EVERY) * EVERY

ScheduledAtToStart(rt) ==
    IF Variant = "claimAlwaysAtDue"
    THEN rt.nextRunAt
    ELSE IF now - rt.nextRunAt <= MISSED_AFTER
         THEN rt.nextRunAt
         ELSE IF rt.missed = "run_once" THEN LatestRun(rt, now) ELSE NoTime

IsDue(r) ==
    /\ routines[r].status = "active"
    /\ routines[r].nextRunAt # NoTime
    /\ routines[r].nextRunAt <= now

Claimable(r) ==
    /\ IsDue(r)
    /\ Variant = "claimOnlyExactlyDue" => routines[r].nextRunAt = now

ActiveTimes == {routines[r].nextRunAt : r \in {q \in Routines : routines[q].status = "active"}} \ {NoTime}

NextDueAt == IF ActiveTimes = {} THEN NoTime ELSE CHOOSE t \in ActiveTimes : \A u \in ActiveTimes : t <= u

Idle == \A h \in Handlers : pc[h] = "idle"

HasTask(k) == \E t \in tasks : t.routineId = k[1] /\ t.scheduledAt = k[2]

Init ==
    /\ now = 0
    /\ up = TRUE
    /\ evictions = 0
    /\ routines = [r \in Routines |-> Absent]
    /\ runs = [k \in RunKeys |-> "none"]
    /\ claimedAt = [k \in RunKeys |-> NoTime]
    /\ admitted = {}
    /\ tasks = {}
    /\ conversations = 0
    /\ pc = [h \in Handlers |-> "idle"]
    /\ claimed = [h \in Handlers |-> {}]
    /\ run = [h \in Handlers |-> NoRun]
    /\ alarm = NoTime
    /\ routinesChanged = FALSE

Tick ==
    /\ now < MaxTime
    /\ ~up \/ Idle
    /\ now' = now + 1
    /\ UNCHANGED <<up, evictions, routines, runs, claimedAt, admitted, tasks, conversations, pc, claimed, run,
                   alarm, routinesChanged>>

Evict ==
    /\ up
    /\ evictions < MaxEvictions
    /\ up' = FALSE
    /\ evictions' = evictions + 1
    /\ pc' = [h \in Handlers |-> "idle"]
    /\ claimed' = [h \in Handlers |-> {}]
    /\ run' = [h \in Handlers |-> NoRun]
    /\ routinesChanged' = FALSE
    /\ UNCHANGED <<now, routines, runs, claimedAt, admitted, tasks, conversations, alarm>>

Open ==
    /\ ~up
    /\ up' = TRUE
    /\ alarm' = NextDueAt
    /\ UNCHANGED <<now, evictions, routines, runs, claimedAt, admitted, tasks, conversations, pc, claimed, run,
                   routinesChanged>>

CreateRoutine(r, kind, missed, at) ==
    /\ up
    /\ routines[r].status = "absent"
    /\ kind = "once" => at > now
    /\ kind = "interval" => at = now
    /\ LET base == [status |-> "active", kind |-> kind, anchor |-> at, missed |-> missed,
                    nextRunAt |-> NoTime, failures |-> 0, conversationId |-> NoConversation, setAt |-> now]
           next == NextRun(base, now)
       IN routines' = [routines EXCEPT ![r] = [base EXCEPT !.nextRunAt = next,
                                                           !.status = IF next = NoTime THEN "done" ELSE "active"]]
    /\ routinesChanged' = TRUE
    /\ UNCHANGED <<now, up, evictions, runs, claimedAt, admitted, tasks, conversations, pc, claimed, run, alarm>>

DeleteRoutine(r) ==
    /\ up
    /\ Stored(r)
    /\ routines' = [routines EXCEPT ![r] = Deleted(routines[r].missed)]
    /\ runs' = [k \in RunKeys |-> IF k[1] = r THEN "none" ELSE runs[k]]
    /\ claimedAt' = [k \in RunKeys |-> IF k[1] = r THEN NoTime ELSE claimedAt[k]]
    /\ routinesChanged' = TRUE
    /\ UNCHANGED <<now, up, evictions, admitted, tasks, conversations, pc, claimed, run, alarm>>

RoutinesChanged ==
    /\ up
    /\ routinesChanged
    /\ alarm' = NextDueAt
    /\ routinesChanged' = FALSE
    /\ UNCHANGED <<now, up, evictions, routines, runs, claimedAt, admitted, tasks, conversations, pc, claimed, run>>

Alarm(h) ==
    /\ up
    /\ pc[h] = "idle"
    /\ h = "alarm" => alarm # NoTime /\ alarm <= now
    /\ alarm' = now
    /\ pc' = [pc EXCEPT ![h] = "claimRunsToStart"]
    /\ UNCHANGED <<now, up, evictions, routines, runs, claimedAt, admitted, tasks, conversations, claimed, run,
                   routinesChanged>>

ClaimRunsToStart(h) ==
    /\ pc[h] = "claimRunsToStart"
    /\ LET due == {r \in Routines : Claimable(r)}
           inserted == {k \in RunKeys : k[1] \in due /\ k[2] = ScheduledAtToStart(routines[k[1]])
                                        /\ runs[k] = "none"}
           stored == [k \in RunKeys |-> IF k \in inserted THEN "claimed" ELSE runs[k]]
           returned == IF Variant = "claimReturnsOnlyNewRuns"
                       THEN inserted
                       ELSE {k \in RunKeys : stored[k] = "claimed"}
           list == {[routineId |-> k[1], scheduledAt |-> k[2],
                     conversationId |-> NoConversation] : k \in returned}
           after(rt) == LET next == NextRun(rt, IF Variant = "nextRunFromDue" THEN rt.nextRunAt ELSE now)
                        IN [rt EXCEPT !.nextRunAt = next,
                                      !.status = IF next = NoTime THEN "done" ELSE "active",
                                      !.setAt = now]
       IN /\ runs' = stored
          /\ claimedAt' = [k \in RunKeys |-> IF k \in inserted THEN now ELSE claimedAt[k]]
          /\ routines' = [r \in Routines |-> IF r \in due THEN after(routines[r]) ELSE routines[r]]
          /\ claimed' = [claimed EXCEPT ![h] = list]
          /\ pc' = [pc EXCEPT ![h] = IF list = {} THEN "arm" ELSE "ownerChat"]
    /\ UNCHANGED <<now, up, evictions, admitted, tasks, conversations, run, alarm, routinesChanged>>

OwnerChat(h) ==
    /\ pc[h] = "ownerChat"
    /\ pc' = [pc EXCEPT ![h] = "routineConversation"]
    /\ UNCHANGED <<now, up, evictions, routines, runs, claimedAt, admitted, tasks, conversations, claimed, run,
                   alarm, routinesChanged>>

ConversationOf(r) == IF Stored(r) THEN routines[r].conversationId ELSE NoConversation

Skip(h, c) ==
    LET rest == claimed[h] \ {c}
    IN /\ claimed' = [claimed EXCEPT ![h] = rest]
       /\ run' = [run EXCEPT ![h] = NoRun]
       /\ pc' = [pc EXCEPT ![h] = IF rest = {} THEN "arm" ELSE "routineConversation"]

RoutineConversation(h) ==
    /\ pc[h] = "routineConversation"
    /\ \E c \in claimed[h] :
        /\ \A other \in claimed[h] : c.scheduledAt <= other.scheduledAt
        /\ IF ~Stored(c.routineId)
           THEN Skip(h, c) /\ UNCHANGED conversations
           ELSE IF ConversationOf(c.routineId) # NoConversation
           THEN /\ run' = [run EXCEPT ![h] = [c EXCEPT !.conversationId = ConversationOf(c.routineId)]]
                /\ pc' = [pc EXCEPT ![h] = "admit"]
                /\ UNCHANGED <<conversations, claimed>>
           ELSE /\ conversations' = conversations + 1
                /\ run' = [run EXCEPT ![h] = [c EXCEPT !.conversationId = conversations + 1]]
                /\ pc' = [pc EXCEPT ![h] = "keepFirstConversation"]
                /\ UNCHANGED claimed
    /\ UNCHANGED <<now, up, evictions, routines, runs, claimedAt, admitted, tasks, alarm, routinesChanged>>

KeepFirstConversation(h) ==
    /\ pc[h] = "keepFirstConversation"
    /\ LET r == run[h].routineId
           kept == IF Stored(r) /\ routines[r].conversationId = NoConversation
                   THEN [routines EXCEPT ![r].conversationId = run[h].conversationId]
                   ELSE routines
           mine == CHOOSE c \in claimed[h] : c.routineId = r /\ c.scheduledAt = run[h].scheduledAt
       IN /\ routines' = kept
          /\ IF ~Stored(r)
             THEN Skip(h, mine)
             ELSE /\ run' = IF Variant = "keepsOwnConversation"
                             THEN run
                             ELSE [run EXCEPT ![h].conversationId = kept[r].conversationId]
                  /\ pc' = [pc EXCEPT ![h] = "admit"]
                  /\ UNCHANGED claimed
    /\ UNCHANGED <<now, up, evictions, runs, claimedAt, admitted, tasks, conversations, alarm, routinesChanged>>

Admit(h) ==
    /\ pc[h] = "admit"
    /\ LET key == <<run[h].conversationId, run[h].routineId, run[h].scheduledAt>>
       IN IF key \in admitted
          THEN UNCHANGED <<admitted, tasks>>
          ELSE /\ admitted' = admitted \cup {key}
               /\ tasks' = tasks \cup {[conversationId |-> run[h].conversationId,
                                        routineId |-> run[h].routineId,
                                        scheduledAt |-> run[h].scheduledAt,
                                        startedAt |-> now,
                                        routineDeleted |-> ~Stored(run[h].routineId),
                                        phase |-> "answer",
                                        succeeded |-> FALSE]}
    /\ pc' = [pc EXCEPT ![h] = "markStarted"]
    /\ UNCHANGED <<now, up, evictions, routines, runs, claimedAt, conversations, claimed, run, alarm,
                   routinesChanged>>

MarkStarted(h) ==
    /\ pc[h] = "markStarted"
    /\ LET k == <<run[h].routineId, run[h].scheduledAt>>
           rest == {c \in claimed[h] : ~(c.routineId = k[1] /\ c.scheduledAt = k[2])}
       IN /\ runs' = IF runs[k] = "claimed" THEN [runs EXCEPT ![k] = "running"] ELSE runs
          /\ claimed' = [claimed EXCEPT ![h] = rest]
          /\ pc' = [pc EXCEPT ![h] = IF rest = {} THEN "arm" ELSE "routineConversation"]
    /\ run' = [run EXCEPT ![h] = NoRun]
    /\ UNCHANGED <<now, up, evictions, routines, claimedAt, admitted, tasks, conversations, alarm,
                   routinesChanged>>

Arm(h) ==
    /\ pc[h] = "arm"
    /\ alarm' = IF Variant = "armIgnoresRoutines" THEN NoTime ELSE NextDueAt
    /\ pc' = [pc EXCEPT ![h] = "idle"]
    /\ UNCHANGED <<now, up, evictions, routines, runs, claimedAt, admitted, tasks, conversations, claimed, run,
                   routinesChanged>>

RecordOutcome(t, succeeded) ==
    /\ up
    /\ t.phase \in {"answer", "settled"}
    /\ (t.phase = "settled" /\ Variant # "unguardedReplayDiffers") => succeeded = t.succeeded
    /\ LET k == <<t.routineId, t.scheduledAt>>
           r == t.routineId
           changed == \/ runs[k] \in {"claimed", "running"}
                      \/ Variant \in {"recordOutcomeUnguarded", "unguardedReplayDiffers"} /\ runs[k] # "none"
           failures == routines[r].failures + 1
       IN /\ runs' = IF changed
                     THEN [runs EXCEPT ![k] = IF succeeded THEN "succeeded" ELSE "failed"]
                     ELSE runs
          /\ routines' = IF ~changed
                         THEN routines
                         ELSE IF succeeded
                              THEN [routines EXCEPT ![r].failures = 0]
                              ELSE [routines EXCEPT
                                      ![r].failures = failures,
                                      ![r].status = IF failures >= PAUSE_AFTER_FAILURES_IN_A_ROW
                                                       /\ routines[r].status = "active"
                                                    THEN "paused"
                                                    ELSE routines[r].status]
    /\ tasks' = (tasks \ {t}) \cup {[t EXCEPT !.phase = IF t.phase = "answer" THEN "settled" ELSE "done",
                                              !.succeeded = succeeded]}
    /\ UNCHANGED <<now, up, evictions, claimedAt, admitted, conversations, pc, claimed, run, alarm,
                   routinesChanged>>

StartDueRuns(h) ==
    \/ ClaimRunsToStart(h)
    \/ OwnerChat(h)
    \/ RoutineConversation(h)
    \/ KeepFirstConversation(h)
    \/ Admit(h)
    \/ MarkStarted(h)
    \/ Arm(h)

Next ==
    \/ Tick
    \/ Evict
    \/ Open
    \/ RoutinesChanged
    \/ \E h \in Handlers : Alarm(h) \/ StartDueRuns(h)
    \/ \E r \in Routines, kind \in {"once", "interval"}, missed \in {"skip", "run_once"}, at \in Time :
        CreateRoutine(r, kind, missed, at)
    \/ \E r \in Routines : DeleteRoutine(r)
    \/ \E t \in tasks, succeeded \in BOOLEAN : RecordOutcome(t, succeeded)

Spec == Init /\ [][Next]_vars

FairSpec ==
    /\ Spec
    /\ WF_vars(Open)
    /\ WF_vars(Alarm("cron"))
    /\ WF_vars(StartDueRuns("cron"))

AtMostOneTaskPerRun ==
    \A k \in RunKeys : Cardinality({t \in tasks : t.routineId = k[1] /\ t.scheduledAt = k[2]}) <= 1

NoTaskForDeletedRoutine == \A t \in tasks : ~t.routineDeleted

SkipNeverStartsLate ==
    \A t \in tasks :
        routines[t.routineId].missed = "skip" => t.startedAt - t.scheduledAt <= MISSED_AFTER

FailureCountedOnce ==
    \A r \in Routines : routines[r].failures <= Cardinality({at \in Time : runs[<<r, at>>] = "failed"})

ActiveHasLaterRun ==
    \A r \in Routines :
        /\ routines[r].status = "active" => routines[r].nextRunAt # NoTime /\ routines[r].nextRunAt > routines[r].setAt
        /\ routines[r].status = "done" => routines[r].nextRunAt = NoTime

ClaimFollowsMissedRule ==
    \A r \in Routines : \A at \in Time :
        runs[<<r, at>>] # "none" =>
            LET at_claim == claimedAt[<<r, at>>]
            IN /\ at <= at_claim
               /\ \/ at_claim - at <= MISSED_AFTER
                  \/ routines[r].missed = "run_once" /\ at = LatestRun(routines[r], at_claim)
               /\ \A other \in Time \ {at} :
                    runs[<<r, other>>] # "none" => claimedAt[<<r, other>>] # at_claim

ArmedWhenIdle ==
    (up /\ Idle /\ ~routinesChanged /\ ActiveTimes # {}) => alarm # NoTime /\ alarm <= NextDueAt

OutcomeNeverChanges ==
    [][\A k \in RunKeys : runs[k] \in {"succeeded", "failed"} => runs'[k] \in {runs[k], "none"}]_vars

ClaimedRunGetsTask ==
    \A k \in RunKeys : (runs[k] = "claimed") ~> (runs[k] = "none" \/ HasTask(k))

DueRoutineGetsClaimed == \A r \in Routines : IsDue(r) ~> ~IsDue(r)

====
