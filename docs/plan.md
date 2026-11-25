# Implementation plan

Goal: a single-user personal agent on the owner's Cloudflare account that chats over web and Telegram, remembers the owner, runs routines, drives a browser and a Linux sandbox, asks before risky actions, and never shows a secret to the model. The requirements are in [SPEC.md](../SPEC.md). Source-verified reference notes are in `refs/NOTES.md` (gitignored).

This file is the plan, not the build. Each step is one unit with its own evidence. A step starts only after the previous step's boxes are checked.

## Delivery

Development is trunk-based. Steps land as small commits pushed directly to `main`, with no branches and no PRs. Each step ends in this order:

1. `bun run check` passes.
2. The commits are pushed to `main`.
3. GitHub Actions deploys to production with `.github/workflows/ci.yml`. The `check` job runs `bun install --frozen-lockfile && bun run check` on every push and pull request. On a push to `main`, the `deploy` job runs after `check` passes. It runs `bunx wrangler deploy` with the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repository secrets, and fails unless the production `/health` returns 200. From S3 on, the job also applies D1 migrations before the deploy.
4. The step's **Prod** check passes against the production URL.

The next step starts only after the Prod check passes. The handoff (what changed, how it was verified in production, what comes next) goes in the last commit message of the step.

A failed Prod check stops all other work. Roll back with `wrangler rollback` when the step changed no stored data. Otherwise fix forward, because a Durable Object SQLite migration and Pi 1.6 storage cannot roll back.

Each step sets its new secrets in production with `wrangler secret put` before it deploys. The step's **Depends on** line lists them.

Landing order and dependencies:

```
S0 scaffold
 └─ S1 spikes (Kernel CDP, sandbox echo)        stop and report if either fails
     └─ S2 DO + Pi + AI Gateway + web chat
         ├─ S3 sign-in + Telegram
         │   └─ S4 memory + routines
         │       └─ S5 approvals + audit        review-gated
         │           ├─ S6 vault                review-gated
         │           │   ├─ S8 browser          review-gated
         │           │   └─ S9 sandbox
         │           └─ S7 Google tools
         └─ S10 activity page, README, deploy button   (after S5 to S9)
```

S7, S8 and S9 touch disjoint files and could run in parallel after S6. S5, S6 and S8 change what the owner sees and approves. They deploy like every other step, and the next step waits for the owner's review of the production result.

## Architecture

### Decisions

| #   | Decision                                                                                                                                                                                                                                                 | Why                                                                                                                                                        | Rejected                                                                                                                                                                           |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Host Pi with `Harness.open` on `openDurableObjectSqliteStorage(ctx.storage)` inside a plain `DurableObject`.                                                                                                                                             | The adapter ships in pi-durable 1.6.0 (`src/storage/sqlite/cloudflare.ts`, host example `test-workers/worker.ts`). One framework, one alarm owner.         | `PiHarness` from `agents`: adds a second framework and makes its Lifecycle the alarm owner. `pi-durable-cloudflare`: pins Pi 1.5.2, before signals and parks. Pattern source only. |
| D2  | One function, `armAlarm()`, sets the DO alarm to the minimum of Pi's `wake.at` (or now + 60 s while active), the next routine due time, and the next host deadline. It is called after every state change and at the end of `alarm()`.                   | A DO has one alarm. Deriving it from stored state makes it idempotent and survives eviction.                                                               | Routines as sleeping Pi tasks: the routine rows must exist for the UI anyway, so that gives two owners.                                                                            |
| D3  | Conversations: one `main` conversation for web and Telegram, plus one conversation per routine.                                                                                                                                                          | A parked approval keeps its conversation busy (verified in `harness/submissions.ts`). Separate conversations keep a routine's question from blocking chat. | One conversation for everything.                                                                                                                                                   |
| D4  | The approval gate is the 1.6.0 example `test/examples/44-approval-gate.ts`, with its in-memory map replaced by an `approvals` row written insert-if-absent.                                                                                              | The hook reruns on every wake, so every write in it must be idempotent. The deadline is memoized with `api.memo` so reruns cannot extend it.               | A sweeper job for expiry: Pi's `until` already wakes the task and reports `expired`.                                                                                               |
| D5  | The action hash is SHA-256 over canonical JSON (sorted keys) of `{tool, args}`. It is the signal key and sits in the `WHERE` clause of the decide update.                                                                                                | "An approval covers the exact action the user saw." `JSON.stringify` is key-order dependent.                                                               | Conversation-wide or always-allow grants (OpenBot): they break the exact-action rule.                                                                                              |
| D6  | One `audit` table is both the audit log and the side-effect intent log. A row is inserted as `started` before the call. Finding a `started` row for the same memo key on a later pass means a crash happened mid-call, and it becomes `outcome_unknown`. | The spec asks for an audit row before a risky action and an intent row before a side effect. They are the same fact.                                       | Two tables that must stay in sync.                                                                                                                                                 |
| D7  | `signalAs(actor, ...)` is the only caller of `harness.signal()`. A test greps the source to keep it that way.                                                                                                                                            | Pi checks nothing about a signal's sender (`harness/types.ts`).                                                                                            | Trusting each call site to remember the check.                                                                                                                                     |
| D8  | The model gets structured browser actions (navigate, snapshot, click, type, submit, fill_from_vault, screenshot). It gets no raw Playwright tool. Actions run through Kernel's HTTPS `playwright.execute`.                                               | Arbitrary code cannot be classified as risky or safe. An open CDP socket pins the DO and keeps the Kernel browser billing.                                 | `@onkernel/browser-loop`: needs Node and `sharp`, and pins an old Pi.                                                                                                              |
| D9  | Vault values never enter the sandbox. Sandbox code sends the handle, and the outbound Worker swaps it for the value when the destination host is on that secret's allowlist.                                                                             | Done-means: "a vault secret never appears in the sandbox".                                                                                                 | Injecting secrets as sandbox environment variables.                                                                                                                                |
| D10 | A new sandbox host is approved through a gated tool, `sandbox_allow_host`. Egress to an unknown host fails fast with 403.                                                                                                                                | Keeps one approval mechanism. Nothing documents holding an outbound request open for minutes.                                                              | Parking the outbound request until a human answers.                                                                                                                                |
| D11 | Sandbox files persist by `DirectoryBackup` of `/workspace` to R2.                                                                                                                                                                                        | Container snapshots expire after 30 days and never pick up a new image.                                                                                    | Snapshots as the only durable layer.                                                                                                                                               |
| D12 | Web UI is a Vite and React SPA served from Workers static assets, talking to the DO over a hibernating WebSocket.                                                                                                                                        | The Worker already exists. Nothing here needs server rendering.                                                                                            | Next.js on Workers.                                                                                                                                                                |
| D13 | Every channel implements `Channel`: `send` delivers one message and `limits` states the sending limits. A channel fed by a webhook also implements `receive`, which verifies and normalizes a request. Telegram is the first webhook channel. The web socket implements `Channel` and parses its own frames. | Intake, approvals and routines never name a channel, so Linq can be added later as one file. | Telegram calls spread through intake and tools. |
| D14 | A decision is its own kind of `Inbound`. On Telegram the approval message carries **Approve** and **Deny** inline buttons whose `callback_data` is the approval id, and the tap arrives as a `callback_query` update. | A tap names one approval. Parsing "yes" out of free text has to guess which request it answers. | Text replies as the only way to decide on Telegram. |
| D15 | Sign-in is Better Auth `emailOTP`. `sendVerificationOTP` sends through `env.EMAIL.send()` inside `waitUntil`, and only for `OWNER_EMAIL`. Any other address gets the same response and no email. | One owner per deploy. Better Auth advises not awaiting the send, so response time does not reveal which address is the owner. | Open sign-up limited only by the `EMAIL` binding's allowlist: one config change would open it. |
| D16 | Telegram identity is a link row in D1, `telegram_links(telegram_user_id, user_id, chat_id)`. The web app issues a 10-minute single-use code, and the owner sends `/start <code>` to the bot. The webhook drops every update whose sender has no link row or whose chat is not private. | The Worker must map a Telegram sender to a `UserAgent` before it can call the DO. A user must message a bot before the bot can message that user, and `/start` does that. | Trusting a configured Telegram user id: it is easy to mistype and proves nothing. |
| D17 | A Telegram send is a side effect under D6. A 429 is a known failure, so the send waits for `retry_after` through `armAlarm()` and tries again. A crash mid-send is `outcome_unknown` and is not retried. | `sendMessage` takes no idempotency key, so a blind retry can deliver twice. | Retrying every failed send. |
| D18 | Tests run on `@cloudflare/vitest-plugin@1.9.2`, not the spec's `@cloudflare/vitest-pool-workers@0.23.0`. | Pool-workers bundles wrangler 4.124, which rejects `scheduling_policy: "durable_object"` and so cannot load `wrangler.jsonc`. The plugin uses miniflare `5.20261123.1`, the same workerd as wrangler 4.168. Pi's own Workers tests use it. | A second, test-only wrangler config without the container: two configs drift. |

### Module layout

```
src/
  worker.ts              fetch router, scheduled(), DO exports. Thin.
  env.ts                 Env type. Parses config once at the boundary.
  auth/                  Better Auth instance (built lazily), owner guard, OTP email, Telegram link
  channels/
    channel.ts           Channel interface and limits type
    telegram.ts          secret header check, Update -> Inbound, sendMessage, getFile -> R2
    web-socket.ts        WS frames <-> Inbound / watch ops
  integrations/          kernel.ts, exa.ts, google.ts  (fetch clients, no state)
  agent/
    user-agent.ts        UserAgent DO: open harness, RPC surface, alarm(). Thin shell.
    harness.ts           buildRegistry(deps) and openHarness(). Called inside the DO.
    alarm.ts             nextAlarm(sources): pure
    actor.ts             Actor type, signalAs()
    intake.ts            dedupe + route an Inbound (decision, answer, or submit)
    audit.ts             effect() wrapper, reconcile on open
    db/                  schema.sql, migrations
    approvals/           hash.ts, policy.ts (risk table), gate.ts, store.ts
    memory/              profile, workstreams, proposals
    routines/            timing.ts (pure), runner.ts
    vault/               crypto.ts, mask.ts, handles.ts
    tools/               web, gmail, calendar, contacts, reminders, ask-user,
                         send-message, memory, browser, sandbox
  sandbox/               sandbox-do.ts, egress.ts, Dockerfile
web/                     SPA: Chat, Activity, Vault, Memory, Settings
test/                    behaviour tests on workerd; test/e2e for wrangler dev
```

### Core types

```ts
type Actor =
	| { kind: "owner"; userId: UserId; via: ChannelId }
	| { kind: "system"; reason: "alarm" | "cron" }; // can never decide an approval

type ChannelId = "web" | "telegram";

type Inbound = {
	id: InboundId; // `telegram:<update_id>` or `web:<client message id>`; becomes the Pi requestId
	channel: ChannelId;
} & (
	| { kind: "message"; text: string; images: R2Key[] }
	| { kind: "decision"; approvalId: string; allow: boolean } // a button tap, see D14
);

type Channel = {
	id: ChannelId;
	limits: { perChatPerSecond: number; perGroupPerMinute: number; totalPerSecond: number; maxTextLength: number };
	send(to: string, message: { text: string; approvalId?: string }): Promise<SendResult>;
};
type WebhookChannel = Channel & {
	receive(request: Request): Promise<{ sender: string; inbound: Inbound } | null>; // null means drop
};
type SendResult = { ok: true } | { ok: false; retryAfterSeconds?: number };

type ApprovalStatus = "pending" | "approved" | "denied" | "expired" | "cancelled";
type AuditStatus = "started" | "succeeded" | "failed" | "blocked" | "outcome_unknown";

type Timing =
	| { kind: "once"; at: number }
	| { kind: "interval"; anchoredAt: number; everyMinutes: number }
	| { kind: "calendar"; repeat: "daily" | "weekdays" | "weekly"; time: string; tz: string; weekday?: number };
type MissedRunRule = "skip" | "run_once";

type Route =
	// what intake does with an Inbound
	| { kind: "decide"; approvalId: string; allow: boolean }
	| { kind: "answer"; questionId: string; text: string }
	| { kind: "submit" };
```

### Durable Object SQLite tables

`meta` (owner id), `inbound_seen`, `approvals`, `audit`, `profile`, `workstreams`, `memory_proposals`, `routines`, `routine_runs`, `questions`, `vault_items`, `browser_sessions`, `sandbox_sessions`, `sandbox_hosts`. Pi's own tables live beside them under its prefix. D1 holds the Better Auth tables, `telegram_links`, and `telegram_link_codes`.

### Flows

**Inbound message.** Worker verifies the caller and builds an `Actor`. On the web the proof is the session cookie. On Telegram the proof is the secret header plus a `telegram_links` row for the sender. The Worker calls `UserAgent.receive(actor, inbound)` and answers Telegram with 200 before the model runs. In one synchronous transaction the DO inserts `inbound_seen` and stops if the row existed. It then routes: a decision, an answer to a parked question, or `conversation.submit({ requestId: inbound.id })`. Pi dedupes on `requestId` as a second layer.

**Risky tool.** `beforeTool` looks the tool up in `policy.ts`. If risky it computes the hash, reads the signal, memoizes `until = now + 30 min`, inserts the `approvals` row if absent, notifies the owner, and returns `{ sleep: { signals, until } }`. A decision goes through `signalAs`. On wake the gate reruns: approved runs the tool with the arguments the gate hashed, denied or expired returns `{ block }` and writes an `audit` row with status `blocked`. The gate is installed last so no later hook can rewrite arguments.

**Side effect.** `effect(api, key, call)` memoizes the key, inserts `audit` as `started`, runs the call, then updates the row. If the insert finds an existing `started` row, or Pi settles the tool as `interrupted`, the row becomes `outcome_unknown`, the tool is not retried, and the owner is told. All tools keep Pi's default `replay: "unsafe"`.

**Routine.** `alarm()` calls `harness.resume()`, then for each due routine applies its missed-run rule, inserts a `routine_runs` row, and submits to that routine's conversation with `requestId = routine:<id>:<scheduledAt>`. Ten consecutive failed runs set `paused`. The 5-minute cron calls `UserAgent.tick()` as a watchdog that re-arms the alarm if retries were exhausted.

## Steps

Every step's unit box runs on workerd with `@cloudflare/vitest-plugin` (D18) and Pi's faux model provider. Tests assert behaviour an owner could observe. The plugin builds the sandbox image when tests start, so `bun run test` needs Docker running.

The **Live** box runs in `wrangler dev` before the push. The **Prod** box runs after the deploy. Unless a step has its own Prod line, the Prod check is the Live check repeated against the production URL.

### S0. Scaffold

Done in `fc27fdf`.

- [x] Depends on: nothing.
- [x] Files: `package.json`, `bun.lock`, `wrangler.jsonc`, `tsconfig.json`, `biome.json`, `vitest.config.ts`, `worker-configuration.d.ts`, `src/worker.ts`, `src/agent/user-agent.ts` (empty class until S2), `test/health.test.ts`. `src/env.ts` waits until config needs parsing. Until then the `Env` that `wrangler types` generates is enough.
- [x] Change: exact-pinned dependencies, Worker that answers `/health`, bindings from the spec's Configuration section, CI script `bun run check` (typecheck, lint, test).
- [x] Result: `bun run check` passes.
- [x] Unit: one test fetches `/health` on workerd.
- [x] Live: `wrangler dev` builds the sandbox image, and `curl /health` returns 200.
- [x] Perf: none. No hot path yet.

### S1. Spikes

Live checks done in `3523e8b`. The Prod check has not run yet.

- [x] Depends on: S0, `KERNEL_API_KEY`, Docker running locally.
- [x] Files: `src/sandbox/{sandbox-do.ts,Dockerfile}`, `test/e2e/{spike-worker.ts,wrangler.spike.jsonc,dev.ts,spike-kernel.ts,spike-sandbox.ts}`.
- [x] Change: a DO opens a CDP WebSocket to a Kernel browser and reads a page title. A DO calls `Sandbox.exec(["echo", "ok"])` over RPC, the path a tool call will take.
- [x] Result: both scripts print the expected value.
- [x] Unit: none. These are live-only by nature.
- [x] Live: `bun run spike:kernel` prints `Example Domain`. `bun run spike:sandbox` prints `ok`. Each script starts `wrangler dev` with `test/e2e/wrangler.spike.jsonc` on a free port, calls `SpikeAgent`, and stops the server.
- [ ] Prod: the `deploy` job builds and pushes the sandbox image, and the production `/health` returns 200. The two spikes then run against the production URL and print the same values. The spikes need a base-URL option in `test/e2e/dev.ts`.
- [x] Perf: baselines for S8 and S9, measured under `wrangler dev` 4.168.0 on macOS with Docker 29.9.3:

  | Step | Samples | Range (ms) |
  |---|---|---|
  | First CDP response (`Browser.getVersion`) | 6 | 230 to 300 |
  | Open the CDP socket | 6 | 1200 to 1574 |
  | `playwright.execute`, goto and title | 6 | 1612 to 2499 |
  | Sandbox cold start and first exec | 3 | 483 to 499 |
  | Sandbox warm exec | 3 | 55 to 62 |

  `browsers.create` takes 1223 to 2956 ms on the first call of a process and about 270 ms after that, so connection setup dominates it.
- [x] Settled: `playwright.execute` works from a DO, so D8 holds. Both socket methods open CDP from a DO: `fetch` with an `Upgrade` header, and `new WebSocket(url)`. Vault autofill in S8 can use either a short-lived socket or `playwright.execute`, and picks by API fit. The `docker.io/cloudflare/sandbox:1.0.3` shim tag exists. `@onkernel/sdk` bundles with no error from its optional `@aws-sdk/client-sts` peer. `wrangler dev` accepts a D1 binding with no `database_id`.

### S2. Durable Object, Pi, AI Gateway, web chat

- [ ] Depends on: S1, `CF_AIG_TOKEN`, gateway ids, `MODEL`.
- [ ] Files: `src/agent/{user-agent,harness,alarm,intake}.ts`, `src/agent/db/`, `src/channels/web-socket.ts`, `web/` (chat page).
- [ ] Change: `UserAgent` opens the harness in `blockConcurrencyWhile`, builds the registry inside the DO, owns the alarm through `armAlarm()`, accepts `Inbound` with dedupe, and streams `conversation.watch()` ops over a hibernating WebSocket.
- [ ] Result: a message typed in the web page gets a streamed reply.
- [ ] Unit: the same inbound id twice creates one submission. After `evictDurableObject` mid-turn, `runDurableObjectAlarm` finishes the turn. A reconnecting socket receives the current value.
- [ ] Live: in `wrangler dev`, send "say hi", see streamed text. Restart `wrangler dev`, reload, history is still there.
- [ ] Perf: time from send to first streamed token, measured in the browser. Fails if the DO adds more than 300 ms over a direct gateway call.
- [ ] Auth is a dev stub here (fixed owner id). S3 replaces it.

### S3. Sign-in and Telegram

- [ ] Depends on: S2, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `BETTER_AUTH_SECRET`, `OWNER_EMAIL`, `EMAIL_FROM`.
- [ ] Files: `src/auth/`, `src/channels/{channel,telegram}.ts`, `migrations/` (generated by a Bun script from `compileMigrations()`, plus the two Telegram link tables), `scripts/telegram-webhook.ts`, `wrangler.jsonc` (`send_email`), `web/` (sign-in, link Telegram), `src/agent/actor.ts`.
- [ ] Change: email and one-time code sign-in through Better Auth on D1 per D15. Telegram linking per D16. The webhook compares the secret header in constant time, copies photos to R2 on receipt, and sends replies under D17. `scripts/telegram-webhook.ts` calls `setWebhook` with `secret_token` and `allowed_updates: ["message", "callback_query"]`.
- [ ] Result: the owner signs in on the web, links Telegram, and texts the agent.
- [ ] Unit: a duplicate update creates one task. A missing or wrong secret header returns 401. An update from an unlinked sender or a group chat is dropped. A code request for any address except `OWNER_EMAIL` sends no email and creates no user. A wrong, expired or reused link code links nothing. With Telegram faked at `fetch`, a photo lands in R2 and a 429 is retried after `retry_after`.
- [ ] Live: sign in with the code printed by `wrangler dev`. Link Telegram, send "hello" from the owner's account and get a reply. Send a photo and see it in R2. Then set `remote: true` on the `EMAIL` binding and receive one real code.
- [ ] Prod: point the Telegram webhook at the production URL, with no tunnel. Sign in with a code that arrives by real email. Send "hello" and a photo from the owner's account.
- [ ] Perf: webhook handler p95 under 2 s. The handler acknowledges before the model runs, because Telegram repeats any request that does not get a 2xx.
- [ ] Known constraint: Telegram needs a public HTTPS URL on port 443, 80, 88 or 8443. For `wrangler dev`, run a `cloudflared` tunnel and point the webhook at it.
- [ ] Known constraint: a real send needs `EMAIL_FROM` on an onboarded sending domain. On the Workers Free plan `OWNER_EMAIL` must also be a verified destination address.

### S4. Memory and routines

- [ ] Depends on: S3.
- [ ] Files: `src/agent/memory/`, `src/agent/routines/`, `src/agent/tools/{memory,reminders,ask-user,send-message}.ts`, `web/` (memory page).
- [ ] Change: profile loaded every turn as a prompt section labelled data. Up to 100 workstreams, enforced on create. Memory tools create proposals that the owner accepts or rejects. Routines use the `Timing` union. `ask_user` parks the routine's conversation on a signal.
- [ ] Result: "remind me every weekday at 9" creates a routine that fires with nobody connected.
- [ ] Unit: `timing.ts` table tests across DST and time zones (ported from OpenInstinct `timing.test.ts`). A routine fires after eviction. After simulated downtime, `skip` runs nothing and `run_once` runs exactly once. Ten failures in a row pause the routine. A parked question resumes with the owner's answer. The 101st workstream is refused. A rejected proposal changes nothing.
- [ ] Live: create a one-minute reminder, close the tab, receive the Telegram message.
- [ ] Perf: `alarm()` with 100 routines due stays under 1 s of CPU.

### S5. Approvals and audit log (review-gated)

- [ ] Depends on: S4.
- [ ] Files: `src/agent/approvals/`, `src/agent/audit.ts`, `src/agent/actor.ts`, `src/agent/intake.ts` (routing), `web/` (approve and deny card).
- [ ] Change: the gate from D4 and D5, the `audit` table from D6, `signalAs` from D7, the risk table in `policy.ts`, and Telegram decisions per D14. A tap is answered with `answerCallbackQuery`, and the buttons are removed once the approval is decided.
- [ ] Result: a risky tool pauses until the owner taps Approve in the web app or on the Telegram message.
- [ ] Unit: a risky tool pauses, the DO is evicted, an approval resumes it, and the tool runs once with the original arguments. Denied and expired both block and write an audit row. Changed arguments ask again. A signal from anyone but the owner is refused. A tap on an approval that is already decided or expired changes nothing. A crash during a send gives `outcome_unknown` with no retry. A grep test fails if `harness.signal(` appears outside `actor.ts`.
- [ ] Live: ask the agent to run `dev_risky_echo`, a tool that `policy.ts` marks risky and that is registered only under `wrangler dev`. No real risky tool exists before S6. See the card in the web app and the buttons in Telegram, tap Approve in Telegram, and see the tool run once, the approval marked `approved`, and its audit row marked `succeeded`.
- [ ] Prod: `dev_risky_echo` does not exist in production. Confirm that, then send one chat message and get a reply, so the installed gate is shown not to block a safe tool. The first real approval in production is the vault secret in S6.
- [ ] Perf: gate overhead on a non-risky tool under 5 ms.
- [ ] **Owner decision before this step**, see Open decisions 1.

### S6. Vault (review-gated)

- [ ] Depends on: S5, `VAULT_MASTER_KEY`.
- [ ] Files: `src/agent/vault/`, `web/` (vault page), hook wiring in `harness.ts`.
- [ ] Change: AES-256-GCM items with per-item associated data. Handles `{{vault:name}}`. `mask()` covers the literal value and its JSON-escaped, URL-encoded, hex and base64 forms, and runs before any truncation. It is applied in `afterTool`, live tool output, outbound channel text, approval cards, audit rows and logs. The UI can add and delete but has no read endpoint.
- [ ] Result: the model can refer to a secret by handle and never sees its value.
- [ ] Unit: after a tool echoes a secret in each encoding, the value appears nowhere in model input, history or tool output. No route returns a stored value. Using a secret requires approval. Decrypt fails with the wrong associated data.
- [ ] Live: add a secret in the UI, ask the agent "what is my github password", and confirm the reply and the stored history contain only the handle.
- [ ] Perf: `mask()` on 1 MB of tool output with 50 secrets under 50 ms.

### S7. Google tools

- [ ] Depends on: S5, Google OAuth client, `EXA_API_KEY`.
- [ ] Files: `src/integrations/{google,exa}.ts`, `src/agent/tools/{web,gmail,calendar,contacts}.ts`, `web/` (settings).
- [ ] Change: link Google through Better Auth with offline access. Exa search and fetch. Gmail read, draft, send. Calendar read, write. Contacts read. Sends and writes are risky and use deterministic ids so a retry cannot duplicate.
- [ ] Result: the agent reads mail freely and asks before sending.
- [ ] Unit: with Google faked at `fetch`, send and calendar write pause for approval, and read does not. An expired token refreshes once. A 401 asks the owner to relink.
- [ ] Live: link the account, then approve one email to yourself and find it in the inbox.
- [ ] Perf: none beyond S5.
- [ ] Risk: in Google's Testing status, refresh tokens likely expire after 7 days. The README must say so.

### S8. Browser (review-gated)

- [ ] Depends on: S6, and the S1 result.
- [ ] Files: `src/integrations/kernel.ts`, `src/agent/tools/browser.ts`, `web/` (live view link).
- [ ] Change: one Kernel profile per owner. Structured actions per D8. Submit and purchase actions are risky. `fill_from_vault` checks the page origin on the server against the secret's allowlist. Filled fields are tagged and masked in every screenshot. A live view link lets the owner take over.
- [ ] Result: the agent completes a task on a real site and stays logged in next time.
- [ ] Unit: with Kernel faked at `fetch`, autofill refuses an origin that is not on the allowlist. A screenshot request carries the mask style whenever a filled field exists. Submit pauses for approval, and click on a plain link does not.
- [ ] Live: log in to a test site with a vault login, close the session, start a new task, and confirm the login persisted. Open the live view.
- [ ] Perf: one action round trip against the S1 baseline. Fails above 2x.
- [ ] Limit to state in the README: submit detection is a host-side classification of the target element. It is a guard, not a proof.

### S9. Sandbox

- [ ] Depends on: S6, and the S1 result.
- [ ] Files: `src/sandbox/`, `src/agent/tools/sandbox.ts`, `wrangler.jsonc`.
- [ ] Change: one sandbox per owner. Tools for exec, read, write and expose port. Backup and restore per D11. Egress per D9 and D10. No model key in the image, the environment or the outbound path.
- [ ] Result: the agent runs commands and the files are still there tomorrow.
- [ ] Unit: first try the real container in the vitest pool, which already builds the image (D18). Otherwise fake the container behind its `exec` interface. Either way, a blocked host returns 403, `sandbox_allow_host` pauses for approval, a handle in a header is swapped only for an allowlisted host, and the environment passed to the container holds no secret.
- [ ] Live (`wrangler dev` with Docker): write a file, stop the sandbox, start it, read the file back. Run `env` and `curl` to an unlisted host and confirm no key and a 403.
- [ ] Perf: cold start and restore time for a 100 MB workspace against the S1 baseline.

### S10. Activity page, README, deploy button

- [ ] Depends on: S5 to S9.
- [ ] Files: `web/` (activity), `README.md`, `package.json` (`cloudflare.bindings` descriptions).
- [ ] Change: one page lists audit rows, pending approvals, routines, browser sessions and sandbox sessions. README covers setup, secrets and limits.
- [ ] Result: a new owner can deploy from the README.
- [ ] Unit: the activity endpoint returns each list and never a secret value.
- [ ] Live: the full Done-means walk in `wrangler dev`, then in production: sign in, chat, approve one email to yourself, run one browser task, run one sandbox command.
- [ ] Perf: activity page loads in under 500 ms with 10,000 audit rows (paginated query).
- [ ] Risk: the deploy button cannot build the sandbox container image. Plan for one-click core deploy plus a documented `bun run deploy:sandbox`.

## Open decisions for the owner

1. **A message arrives while an approval is pending in the same conversation.** Pi keeps that conversation busy while it is parked. The choices: queue the message until the decision, or treat it as cancelling the request and handle the new message. Recommendation: cancel, because "actually, do this instead" is the common case and a silent 30-minute block is worse. This is the `Route` function in `intake.ts`, about ten lines, and it is the owner's to write in S5.
2. **Who delivers replies on Telegram.** Recommendation: the host sends the turn's final text to the channel the message came from, and `send_message` covers proactive messages. OpenInstinct instead sends only through `send_message`.
3. **What `send_message` can reach.** A bot can message only a user who started it, so on Telegram the only recipient is the owner. "Messages anyone except the user" then means email through Gmail until another channel exists. Recommendation: accept that, and keep the risk rule in `policy.ts` for when Linq arrives.

## Unproven until a step proves it

- A CDP WebSocket on port 8443 from a deployed DO. S1 proved it under local workerd only, which does not apply Cloudflare's outbound port rules (S1 Prod).
- The first production deploy: the container image push, the D1 database and R2 bucket ids, and the `send_email` binding (S1).
- That the 1.6.0 `beforeTool` sleep survives `evictDurableObject` in the workerd test pool (S5). The Pi example proves it on in-memory storage only.
- Whether `update_id` alone is a safe dedupe key. Telegram picks the next id at random after a week with no updates (S3).
- The `send_email` binding in the workerd test pool, and a real send from an onboarded domain (S3).
- Better Auth 1.7.28 `emailOTP` on D1. The code-level notes were read from 1.7.18 and cover the phone plugin (S3).
- One-click deploy with a container (S10).
