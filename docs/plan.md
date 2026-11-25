# Implementation plan

The goal is a single-user personal agent on the owner's Cloudflare account. It chats over web and Telegram, remembers the owner, runs routines, drives a browser and a Linux sandbox, asks before risky actions, and never shows a secret to the model. [SPEC.md](../SPEC.md) has the requirements. `refs/NOTES.md` (gitignored) has the source-verified reference notes.

This file covers only the work left. The git history holds the design and evidence of the steps already built.

## Delivery

Each step lands as small commits pushed to `main` and ends in this order:

1. `bun run check` passes. It needs Docker, because the test pool builds the sandbox image.
2. The commits are pushed to `main`. `.github/workflows/ci.yml` runs the checks, applies D1 migrations, deploys, and fails unless production `/health` returns 200.
3. The step's **Prod** check passes. Without its own Prod line, the Prod check is the **Live** check (run in `wrangler dev`) repeated against production.
4. The last commit message holds the handoff: what changed, how production proved it, and what comes next.

A failed Prod check stops all other work. Roll back with `wrangler rollback` only when the step changed no stored data. Otherwise fix forward. A step sets its new secrets with `wrangler secret put` before it deploys.

```
S0 to S4b                                  done
 └─ S5 approvals + audit                   review-gated
     ├─ S6 vault                           review-gated
     │   ├─ S8 browser                     review-gated
     │   └─ S9 sandbox
     └─ S7 Google tools
S10 activity page, README, deploy button   after S5 to S9
```

S7, S8, and S9 touch disjoint files and can run in parallel after S6. A review-gated step deploys like any other, and the next step waits for the owner's review of the production result.

## Decisions for the steps left

The numbers match earlier commits. Rows for built decisions are gone.

| # | Decision | Why | Rejected |
| --- | --- | --- | --- |
| D4 | The approval gate is Pi's `test/examples/44-approval-gate.ts`, with its in-memory map replaced by an `approvals` row written insert-if-absent. The deadline is memoized with `api.memo`. | The hook reruns on every wake, so each write in it must be idempotent, and a rerun must not extend the deadline. | A sweeper for expiry. Pi's `until` already wakes the task and reports `expired`. |
| D5 | The action hash is SHA-256 over canonical JSON (sorted keys) of `{tool, args}`. It is the signal key and sits in the `WHERE` clause of the decide update. | An approval covers the exact action the owner saw. `JSON.stringify` depends on key order. | Conversation-wide grants. They break the exact-action rule. |
| D6 | One `audit` table is both the audit log and the side-effect intent log. A row is inserted as `started` before the call. A `started` row found again for the same memo key means a crash mid-call, and it becomes `outcome_unknown`. | The audit row and the intent row are the same fact. | Two tables that must stay in sync. |
| D7 | `signalAs(actor, ...)` in `src/agent/actor.ts` is the only caller of `harness.signal()`. A test greps the source to keep it that way. | Pi checks nothing about a signal's sender. | Trusting each call site. |
| D8 | The model gets structured browser actions (navigate, snapshot, click, type, submit, fill_from_vault, screenshot), run through Kernel's HTTPS `playwright.execute`. | Arbitrary code cannot be classified as risky. An open CDP socket pins the DO and keeps the browser billing. | `@onkernel/browser-loop`. It needs Node and `sharp`. |
| D9 | Vault values never enter the sandbox. Sandbox code sends the handle, and the outbound Worker swaps in the value only for a host on that secret's allowlist. | A vault secret must never appear in the sandbox. | Secrets as sandbox environment variables. |
| D10 | A new sandbox host is approved through a gated tool, `sandbox_allow_host`. Egress to an unknown host fails fast with 403. | One approval mechanism. | Holding the outbound request open until the owner answers. |
| D11 | Sandbox files persist by `DirectoryBackup` of `/workspace` to R2. | Container snapshots expire after 30 days and never pick up a new image. | Snapshots as the only durable layer. |
| D14 | On Telegram the approval message carries **Approve** and **Deny** buttons whose `callback_data` is the approval id. The tap arrives as a `callback_query` and becomes a decision `Inbound`. | A tap names one approval. Free text has to guess. | Text replies as the only way to decide. |
| D17 | A Telegram send is a D6 side effect. A 429 waits for `retry_after` and tries again. A crash mid-send is `outcome_unknown` with no retry. | `sendMessage` takes no idempotency key. | Retrying every failed send. |
| D18 | A message that arrives while an approval is pending in its conversation is submitted like any other message. Pi queues it as a follow-up and runs it after the gated run answers. The Telegram approval message and the web card both say that new messages wait for the decision. | The request stays until the owner decides, so a stray message cannot remove it. Queueing is Pi's default, so `receive` gets no new routing rule. | Cancelling the request on a new message. Dropping the message. A notice for each queued message, which needs a query and an audited send to repeat one line of the card. |

New types: `ApprovalStatus = "pending" | "approved" | "denied" | "expired" | "cancelled"`, `AuditStatus = "started" | "succeeded" | "failed" | "blocked" | "outcome_unknown"`, and a decision variant of `Inbound`, `{ kind: "decision"; approvalId; allow }`.

New DO tables: `approvals`, `audit`, `vault_items`, `browser_sessions`, `sandbox_sessions`, `sandbox_hosts`. Each one is a new entry in `MIGRATIONS`.

**Risky tool flow.** `beforeTool` looks the tool up in `policy.ts`. For a risky tool it computes the hash, reads the signal, memoizes `until = now + 30 min`, inserts the `approvals` row if absent, notifies the owner, and returns `{ sleep: { signals, until } }`. A decision goes through `signalAs`. On wake the gate reruns. An approved request runs with the arguments the gate hashed. A denied or expired one returns `{ block }` and writes an `audit` row as `blocked`. The gate is installed last, so no later hook can rewrite arguments.

**Side effect flow.** For a tool that `policy.ts` lists, the gate's `beforeTool` inserts the `audit` row as `started` (insert-if-absent, keyed on the tool task), and its `afterTool` settles it: `blocked`, `outcome_unknown` for a result Pi marks `interrupted`, `failed` for an error, and `succeeded` otherwise. No tool body writes audit rows, so a new risky tool cannot skip them. A Telegram reply send inserts its own row before the call and settles it after, and a send found in flight after a crash becomes `outcome_unknown`. Nothing is retried. Effect tools keep Pi's default `replay: "unsafe"`.

## Facts the steps left rely on

**Storage**
- App tables live in the DO's SQLite beside Pi's `pi_` tables. Write them through chord's `DurableObjectSqliteDatabase` (`openDb` in `src/agent/db.ts`), which shares Pi's queue. A direct `ctx.storage.sql` write can land inside one of Pi's open transactions.
- `MIGRATIONS` in `src/agent/db.ts` is an ordered list of SQL strings, tracked by the `app_schema` row. Each runs once in a transaction. A step that changes an app table appends one entry. Production is at version 2.

**Conversations and tools**
- `MODES` in `src/agent/modes.ts` maps each conversation mode to its tools and prompt sections. `UserAgent.#applyMode` writes the tool list into Pi's `AgentState.tools`. A new tool reaches the model only once it is in `MODES`. A name in `MODES` that is not registered throws on open.
- Pi reruns an interrupted tool only when it is `replay: "safe"`, and the rerun gets its first `api.memo` values back. The memory tools are safe because their writes are idempotent.
- `src/agent/reply.ts` is one durable task per submission whose final text goes to Telegram, both inbound messages and routine runs. It commits an `inFlight` flag before each send, so a crash mid-send ends as `outcome_unknown`. S5 adds the D6 audit row for each send.
- An inbound id is the Pi `requestId`. Telegram update ids are also deduped in the DO through the `app.admitted` doc, which keeps the last 2,000. There is no `inbound_seen` table. S5 adds one only if decisions need it.
- A conversation is busy while a run works on an input, and a run parked in `beforeTool` is still working. An input to a busy conversation queues in `pi.inbox` as a follow-up, and Pi places one follow-up each time a run answers (`refs/pi/packages/durable/README.md`, "Busy Conversations"). D18 relies on that default. Never submit an owner message with `whenBusy: "steer"` or `"reject"`.
- An approval makes only its own conversation busy. A routine that waits for an approval does not delay a message to the main chat.
- `ask_user` works only in a routine conversation. The owner's next Telegram message within an hour answers it.

**Tests**
- Tests run `test/worker.ts`, which re-exports production code and overrides `UserAgent.modelAccess()` with Pi's faux provider and `UserAgent.now()` with `travel(ms)`. Scripts can return tool calls, `{ providerError: true }`, and `{ hangUntilAborted: true }`.
- Pi sends tools and sections as `pi.system` change messages. `modelView()` and `lastModelView(userId)` in `test/helpers.ts` fold them into what the model saw.

**Operations**
- Telegram cannot reach `wrangler dev` from the development machine, whose network blocks port 7844. Telegram live checks run in production only. Local sign-in reads the code from the `wrangler dev` log.
- A Worker var and a secret cannot share a name. To turn a var into a secret, deploy without the var first, then run `wrangler secret put`.
- The CI token needs **D1: Edit** (shown as **D1 Write** in the newer editor). Without it, migrations fail with error 7403.
- After a Better Auth upgrade, run `scripts/auth-migration.ts` to regenerate `migrations/0001_better_auth.sql`.
- `wrangler tail` once showed a delivered alarm as `canceled`. Treat that as unexplained, not as a failure, until a run goes missing.

Baselines for S8 and S9, measured under `wrangler dev`:

| Path | Samples | Range (ms) |
|---|---|---|
| Kernel `playwright.execute`, goto and title | 6 | 1612 to 2499 |
| Open a CDP socket to Kernel | 6 | 1200 to 1574 |
| Sandbox cold start and first exec | 3 | 483 to 499 |
| Sandbox warm exec | 3 | 55 to 62 |

## Steps

Unit tests run on workerd with `@cloudflare/vitest-plugin` and Pi's faux model. They assert what an owner could observe.

### S5. Approvals and audit log (review-gated)

- [ ] Files: `src/agent/approvals/`, `src/agent/audit.ts`, `src/agent/actor.ts`, `src/agent/intake.ts`, `web/` (approve and deny card).
- [ ] Change: the gate (D4, D5), the `audit` table (D6), the `signalAs` grep test (D7), the risk table in `policy.ts`, and Telegram decisions (D14). A tap is answered with `answerCallbackQuery`, and the buttons are removed once the approval is decided. `receive` branches on `inbound.kind`. A decision goes to the decide update. A message takes the same path as today (D18).
- [ ] Unit: a risky tool pauses, the DO is evicted, an approval resumes it, and the tool runs once with the original arguments. Denied and expired both block and write an audit row. Changed arguments ask again. A signal from anyone but the owner is refused. A tap on a decided or expired approval changes nothing. A message sent during a pending approval starts no run and leaves the approval pending. After an approval, a denial, or an expiry, that message gets its own reply, and the tool has run at most once with the original arguments. A crash during a send gives `outcome_unknown` with no retry. The grep test fails if `harness.signal(` appears outside `actor.ts`.
- [ ] Live: ask the agent to run `dev_risky_echo`, which `policy.ts` marks risky and which exists only under `wrangler dev`. See the card on the web, send one more web message and get no reply yet, tap Approve on the card, and see the tool run once, the waiting message answered after it, the approval `approved`, and its audit row `succeeded`. Telegram cannot deliver a button tap to `wrangler dev`, so the tap path is proved by the unit tests.
- [ ] Prod: confirm `dev_risky_echo` does not exist, then send one chat message and get a reply, so the gate is shown not to block a safe tool. Measure the Telegram webhook p95 with `wrangler tail`, which no earlier step measured.
- [ ] Perf: gate overhead on a non-risky tool under 5 ms.

### S6. Vault (review-gated)

- [ ] Depends on: `VAULT_MASTER_KEY`.
- [ ] Files: `src/agent/vault/`, `web/` (vault page), hook wiring in `harness.ts`.
- [ ] Change: AES-256-GCM items with per-item associated data. Handles look like `{{vault:name}}`. `mask()` covers the literal value and its JSON-escaped, URL-encoded, hex, and base64 forms, and runs before any truncation. It applies in `afterTool`, live tool output, outbound channel text, approval cards, audit rows, and logs. The UI can add and delete but has no read endpoint.
- [ ] Unit: after a tool echoes a secret in each encoding, the value appears nowhere in model input, history, or tool output. No route returns a stored value. Using a secret requires approval. Decrypt fails with the wrong associated data.
- [ ] Live: add a secret in the UI, ask "what is my github password", and confirm the reply and the stored history hold only the handle.
- [ ] Perf: `mask()` on 1 MB of tool output with 50 secrets under 50 ms.

### S7. Google tools

- [ ] Depends on: S5, a Google OAuth client, `EXA_API_KEY`.
- [ ] Files: `src/integrations/{google,exa}.ts`, `src/agent/tools/{web,gmail,calendar,contacts}.ts`, `web/` (settings).
- [ ] Change: link Google through Better Auth with offline access. Exa search and fetch. Gmail read, draft, and send. Calendar read and write. Contacts read. Sends and writes are risky and use deterministic ids, so a retry cannot duplicate.
- [ ] Unit: with Google faked at `fetch`, send and calendar write pause for approval and read does not. An expired token refreshes once. A 401 asks the owner to relink.
- [ ] Live: link the account, approve one email to yourself, and find it in the inbox.
- [ ] Risk: in Google's Testing status, refresh tokens likely expire after 7 days. The README must say so.

### S8. Browser (review-gated)

- [ ] Files: `package.json` (`@onkernel/sdk@0.154.0`), `src/integrations/kernel.ts`, `src/agent/tools/browser.ts`, `web/` (live view link).
- [ ] Change: one Kernel profile per owner and the D8 actions. Submit and purchase are risky. `fill_from_vault` checks the page origin on the server against the secret's allowlist. Filled fields are tagged and masked in every screenshot. A live view link lets the owner take over.
- [ ] Unit: with Kernel faked at `fetch`, autofill refuses an origin off the allowlist. A screenshot request carries the mask style whenever a filled field exists. Submit pauses for approval, and a click on a plain link does not.
- [ ] Live: log in to a test site with a vault login, close the session, start a new task, and confirm the login persisted. Open the live view.
- [ ] Perf: one action round trip, failing above 2x the baseline.
- [ ] README limit: submit detection classifies the target element on the host. It is a guard, not a proof.

### S9. Sandbox

- [ ] Files: `src/sandbox/`, `src/agent/tools/sandbox.ts`, `wrangler.jsonc`, `package.json` (`@cloudflare/sandbox@1.0.3`, the version the Dockerfile's shim image pins).
- [ ] Change: one sandbox per owner. Tools for exec, read, write, and expose port. Backup and restore (D11). Egress (D9, D10). No model key in the image, the environment, or the outbound path.
- [ ] Unit: try the real container in the test pool first, and fall back to faking it behind `exec`. A blocked host returns 403, `sandbox_allow_host` pauses for approval, a handle in a header is swapped only for an allowlisted host, and the container environment holds no secret.
- [ ] Live, in `wrangler dev` with Docker: write a file, stop and start the sandbox, and read the file back. Run `env` and `curl` to an unlisted host, and confirm no key and a 403.
- [ ] Perf: cold start and restore of a 100 MB workspace against the baseline.

### S10. Activity page, README, deploy button

- [ ] Files: `web/` (activity), `README.md`, `package.json` (`cloudflare.bindings` descriptions).
- [ ] Change: one page lists audit rows, pending approvals, routines, browser sessions, and sandbox sessions. The README covers every secret, the token scopes, and the limits.
- [ ] Unit: the activity endpoint returns each list and never a secret value.
- [ ] Live: the full Done-means walk in `wrangler dev`, then in production.
- [ ] Perf: the page loads in under 500 ms with 10,000 audit rows.
- [ ] Risk: the deploy button cannot build the container image. Plan a one-click core deploy plus a documented `bun run deploy:sandbox`.

## Open decisions for the owner

1. **What `send_message` can reach.** A bot can message only a user who started it, so on Telegram the only recipient is the owner. Messaging anyone else means Gmail until another channel exists. The recommendation is to accept that and keep the risk rule in `policy.ts` for later channels.

## Unproven

- A CDP WebSocket on port 8443 from a deployed DO. Local workerd does not apply Cloudflare's outbound port rules (S8).
- That a `beforeTool` sleep survives `evictDurableObject` in the workerd test pool. Pi proves it on in-memory storage only (S5).
- That a follow-up queued behind a run parked in `beforeTool` survives `evictDurableObject` and runs after the decision. A test in S5 proves the queueing before the gate is built (S5).
- That `update_id` alone is a safe dedupe key. Telegram picks the next id at random after a week with no updates. Keying on `update_id` plus `message_id` would close it (S5).
- One-click deploy with a container (S10).
