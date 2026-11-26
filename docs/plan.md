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
S0 to S6                                   done (S5 and S6 await the owner's review)
 └─ S5 approvals + audit
     ├─ S6 vault
     │   ├─ S8 browser
     │   │   S8a worker and run_browser (review-gated) ─ S8b ref tools ─ S8c vault autofill
     │   │                                         └─ S8d images (review-gated)
     │   └─ S9 sandbox
     └─ S7 web and Google tools
         S7a web tools ─ S7b Google link and read tools ─ S7c Google write tools
S10 activity page, README, deploy button   after S5 to S9
```

S8 and S9 can run in parallel. They share four files, `src/agent/modes.ts`, `src/agent/approvals/policy.ts`, `src/agent/db.ts`, and `scripts/guard.ts`, and each adds only its own entries there. S8a, S8b, and S8c land in that order. S8d needs only S8a.

## Decisions for the steps left

The numbers match earlier commits. Rows for built decisions are gone.

| # | Decision | Why | Rejected |
| --- | --- | --- | --- |
| D6 | One `audit` table is both the audit log and the side-effect intent log. A row is inserted as `started` before the call. A `started` row found again for the same memo key means a crash mid-call, and it becomes `outcome_unknown`. | The audit row and the intent row are the same fact. | Two tables that must stay in sync. |
| D8 | The browser worker gets OpenInstinct's tools: `playwright_execute` with model-written code first, the ref tools second, and `computer_action` last. Every one runs over Kernel's HTTPS API. | The owner wants the browser to work as OpenInstinct's does. Model-written Playwright code finishes a page in one call where fixed actions take several. | Fixed actions only, with a submit classifier in code. It was the earlier D8, and it gave a code-level guard that this design gives up. `@onkernel/browser-loop`, which needs Node and `sharp`. |
| D9 | Vault values never enter the sandbox. Sandbox code sends the handle in a request header, and the outbound Worker swaps in the value only for an origin on that secret's allowlist. It runs `mask()` over the headers and body of the response to a swapped request. | A vault secret must never appear in the sandbox. A host that echoes request headers would otherwise put the value in stdout, `/workspace`, and the R2 backup. | Secrets as sandbox environment variables. |
| D10 | A new sandbox host is approved through a gated tool, `sandbox_allow_host`. Egress to an unknown host fails fast with 403. | One approval mechanism. | Holding the outbound request open until the owner answers. |
| D11 | Sandbox files persist by `DirectoryBackup` of `/workspace` to R2. | Container snapshots expire after 30 days and never pick up a new image. | Snapshots as the only durable layer. |
| D12 | A handle becomes a value in two sinks only: browser `fill_from_vault` and the sandbox outbound header swap. `openSecret(name, sink)` in `src/agent/vault/` is the only function that decrypts for use, and `scripts/guard.ts` allows only those two callers plus the localhost dev tool. | OpenInstinct never puts a value in a tool argument or result (`refs/NOTES.md`, surprise 3). A handle substituted into any argument would let an injected `send_email` carry a secret out. | Substituting `{{vault:name}}` in every tool argument. |
| D13 | The allowlist is the approval. `fill_from_vault` is `"audit"` in `POLICY`, not `"approve"`. The sandbox header swap is no tool call, so the outbound Worker writes its own `audit` row, as the Telegram send does. | The approval hash covers `{tool, args}`, and a browser session id changes each task, so every login would need a tap and routines would stall. The value can only reach an origin the owner chose. | Approving each use. Remembered approvals per secret and origin, a second mechanism. |
| D14 | One allowlist per secret, a sorted list of exact origins (`https://host[:port]`, no wildcards, `https` only). The browser compares the origin of the frame that receives the value. The sandbox compares the request origin. | One rule for both sinks. An iframe from another origin on an allowlisted page must not receive the value. | Host suffix matching. Separate browser and sandbox lists. |
| D19 | Google tokens stay in Better Auth's `account` table in D1, encrypted with `account.encryptOAuthTokens`. `src/integrations/google.ts` is the only caller of `auth.api.getAccessToken` and `auth.api.refreshToken`, and it passes `userId` with no headers. Tools receive `deps.google`, which takes a URL and returns parsed JSON. | Better Auth already refreshes and stores tokens. A tool that never holds a token cannot print one. | A token table in the Durable Object. The `googleapis` SDK, which OpenInstinct uses with Vercel Connect. |
| D20 | Third-party text reaches the model through one function, `untrusted(source, text)` in `src/agent/tools/untrusted.ts`. It runs OpenInstinct's redaction patterns, cuts the text to a limit, and wraps it in `<untrusted source="...">`. One persona paragraph says that such text is data. | OpenInstinct repeats "treat as untrusted" in five tool descriptions and redacts only Gmail. One function covers web pages, email, events, and contacts. | A warning sentence in each tool description. |
| D21 | `gmail_send` and `calendar_create_event` are `"approve"`. `gmail_create_draft` and `web_fetch` are `"audit"`. Every other S7 tool reads only and has no `POLICY` entry. Chat and routine conversations get the same S7 tools. | OpenInstinct has no gate, so it gives scheduled runs read-only Google tools. Our gate asks the owner, so a routine can ask to send. A draft lets a routine prepare mail overnight without an approval that expires. `web_fetch` can carry model-readable text to any host, so it leaves a trail. | Read-only routines. Approving drafts. |
| D22 | Each Google write takes its id from `api.memo`. The calendar event id is 32 hex characters, and a 409 on insert means the event exists, so the tool fetches it. The Gmail `Message-ID` is `<pda-{id}@{EMAIL_FROM domain}>`, which Gmail replaces on send (S7c). Both tools keep `replay: "unsafe"`. | OpenInstinct derives the same ids from `session:callId`. `api.memo` is this repository's form of that key. | `replay: "safe"` for the calendar tool. A rerun passes the gate again, and that path is unproven. |
| D23 | A Telegram approval message carries buttons only when it shows every argument. Above the 3,000-character cut it carries a link to the web card and no buttons. | An approval covers the exact action the owner saw. A long email body is cut today, and the buttons still work. | A cap on the email body. |
| D24 | A browser worker does the browsing, in its own conversation and on its own model. The coordinator reaches it only through `run_browser`, and only the coordinator talks to the owner. | OpenInstinct's design. Snapshots and scripts stay out of the chat context, a task can continue under its `taskId`, and the worker's tool list holds no way to message anyone. | Browser tools on the main agent. |
| D25 | Browsers are read-only on the owner's profile by default. A login needs a writer created with `save_changes: true`, one at a time, deleted after sign-in. | OpenInstinct's rule. Kernel replaces the whole profile on each save, and the last save wins. Read-only browsers let a routine and a chat task run at once. | One browser at a time for the whole Durable Object. |
| D26 | `src/integrations/kernel.ts` uses `@onkernel/sdk@0.154.0`, as SPEC says, with `maxRetries: 0` on `playwright.execute` and `computer.batch`. | OpenInstinct's calls port almost line for line. S1 proved that the SDK bundles and runs in a Durable Object. | Raw `fetch`. It was right for seven endpoints and is not for the fifteen that the worker's tools use. |
| D27 | `fill_from_vault` runs OpenInstinct's steps inside `playwright.execute` scripts: classify the form, check the frame origin, tag the inputs, write from the frame. Browsers are created without telemetry. | The origin check and the write happen in one frame. Kernel stores script text only when telemetry is on. | OpenInstinct's CDP socket from the server, which pins the Durable Object. Kernel's vault `fill` API, which keeps a second copy of each secret and has no destination allowlist. |
| D28 | The worker calls `request_approval` before a purchase, a message to another person, a destructive change, or another consequential action. The tool is `"approve"` in `POLICY`, so the existing gate, cards, expiry, and audit apply. The worker decides when to call it. | OpenInstinct's rule, with the owner's tap in place of a chat reply. Model-written code cannot be classified in code, so the prompt carries the rule, as it does in OpenInstinct. | A submit classifier with a server-read preview. It fits fixed actions only. Passing the authorization as text through the coordinator, which gives no tap and no audit row. |
| D29 | Routine steps need no tap: a search, a login with a vault secret, a form that changes nothing outside the task. | OpenInstinct's coordinator works on routine, reversible steps without asking. D13 already lets a routine log in unattended. | A tap for every form submit, as SPEC read before. |
| D30 | The model never sees a Kernel live view URL. It sends the owner `${appUrl}/browser`. That page mints a `control` URL with a 10-minute lifetime after it checks the owner's session. | A Kernel live view URL cannot be revoked, so it is a credential. A URL in a tool result stays in history and in Telegram. The vault setup link works the same way. | OpenInstinct returns the URL to the coordinator, which passes it to the user. |

New DO tables: `browser_tasks`, `browser_sessions`, `browser_images`, `sandbox_sessions`, `sandbox_hosts`. Each one is a new entry in `MIGRATIONS`.

**Risky tool flow.** A new risky tool needs only a `POLICY` entry in `src/agent/approvals/policy.ts`: `"approve"` gates it on the owner, and `"audit"` only records it. `approvalGate` in `src/agent/approvals/gate.ts` does the rest. It keys the approval and the `Decision` signal on the SHA-256 of canonical `{tool, args}`, memoizes a 30-minute deadline, notifies the owner on the web card and in Telegram, and blocks a denied or expired call. It is installed last in `buildRegistry`, so no later hook can rewrite arguments. A decision reaches `UserAgent.receive` as `{ kind: "decision" }` and goes through `signalAs`, the only caller of `harness.signal()` that `scripts/guard.ts` allows.

**Side effect flow.** For a tool that `policy.ts` lists, the gate's `beforeTool` inserts the `audit` row as `started` (insert-if-absent, keyed on the tool task), and its `afterTool` settles it: `blocked`, `outcome_unknown` for a result Pi marks `interrupted`, `failed` for an error, and `succeeded` otherwise. No tool body writes audit rows, so a new risky tool cannot skip them. A Telegram reply send inserts its own row before the call and settles it after, and a send found in flight after a crash becomes `outcome_unknown`. Nothing is retried. Effect tools keep Pi's default `replay: "unsafe"`.

## Facts the steps left rely on

**Storage**
- App tables live in the DO's SQLite beside Pi's `pi_` tables. Write them through chord's `DurableObjectSqliteDatabase` (`openDb` in `src/agent/db.ts`), which shares Pi's queue. A direct `ctx.storage.sql` write can land inside one of Pi's open transactions.
- `MIGRATIONS` in `src/agent/db.ts` is an ordered list of SQL strings, tracked by the `app_schema` row. Each runs once in a transaction. A step that changes an app table appends one entry. Production is at version 4, which added `vault_items` and `vault_setups`.

**Conversations and tools**
- `MODES` in `src/agent/modes.ts` maps each conversation mode to its tools and prompt sections. `UserAgent.#applyMode` writes the tool list into Pi's `AgentState.tools`. A new tool reaches the model only once it is in `MODES`. A name in `MODES` that is not registered throws on open.
- Pi reruns an interrupted tool only when it is `replay: "safe"`, and the rerun gets its first `api.memo` values back. The memory tools are safe because their writes are idempotent.
- `src/agent/reply.ts` is one durable task per submission whose final text goes to Telegram, both inbound messages and routine runs. Each chunk writes an `audit` row before the send and commits an `inFlight` flag, so a crash mid-send ends as `outcome_unknown` with no retry.
- An inbound id is the Pi `requestId`. Telegram update ids are also deduped in the DO through the `app.admitted` doc, which keeps the last 2,000. A decision needs no dedupe, because a second tap on a decided approval changes nothing.
- The web socket carries an `approvals` server frame with every open approval and a `decide` client frame. S10's activity page can read the same rows.
- `dev_risky_echo` and `dev_vault_echo` are registered only when `BETTER_AUTH_URL` is on `localhost`. The test worker turns it on.
- A conversation is busy while a run works on an input, and a run parked in `beforeTool` is still working. An input to a busy conversation queues in `pi.inbox` as a follow-up, and Pi places one follow-up each time a run answers (`refs/pi/packages/durable/README.md`, "Busy Conversations"). D18 relies on that default. Never submit an owner message with `whenBusy: "steer"` or `"reject"`.
- A message sent while an approval is pending queues behind the parked run and gets its own reply after the decision or the expiry.
- An approval makes only its own conversation busy. A routine that waits for an approval does not delay a message to the main chat.
- `ask_user` works only in a routine conversation. The owner's next Telegram message within an hour answers it.
- A tool can create an ownerless conversation inside `api.commit` with `tx.createConversation` and `configure(tx, id, { model, tools })`, submit to it through `api.conversation(id)` with `notify: { taskId: api.taskId, key }`, and park on `SubmissionSettled.key(key)`. A conversation made this way has no model until `configure` sets one, and settles `unanswered` with `no_model` otherwise. The tool reads the answer with `api.commit((tx) => tx.entry(settled.answer))`. A later call that submits to the same conversation finds its earlier turns in the model input. While the worker parks on a `beforeTool` sleep, the calling tool stays `sleeping`; both survive an eviction, and a signal to the worker's tool resumes both (`test/pi-proofs.test.ts`).

**Tests**
- Tests run `test/worker.ts`, which re-exports production code and overrides `UserAgent.modelAccess()` with Pi's faux provider and `UserAgent.now()` with `travel(ms)`. The Harness reads the same clock, so `travel` also moves Pi deadlines.
- Every test signs in as the one owner, so tests share a Durable Object unless they delete the user, as `test/approvals.test.ts` does after each test. A pending approval left by one test keeps the conversation busy for the next. Scripts can return tool calls, `{ providerError: true }`, and `{ hangUntilAborted: true }`.
- Pi sends tools and sections as `pi.system` change messages. `modelView()` and `lastModelView(userId)` in `test/helpers.ts` fold them into what the model saw.

**Operations**
- Telegram cannot reach `wrangler dev` from the development machine, whose network blocks port 7844. Telegram live checks run in production only. Local sign-in reads the code from the `wrangler dev` log.
- A Worker var and a secret cannot share a name. To turn a var into a secret, deploy without the var first, then run `wrangler secret put`.
- The CI token needs **D1: Edit** (shown as **D1 Write** in the newer editor). Without it, migrations fail with error 7403.
- After a Better Auth upgrade, run `scripts/auth-migration.ts` to regenerate `migrations/0001_better_auth.sql`.
- `wrangler tail` once showed a delivered alarm as `canceled`. Treat that as unexplained, not as a failure, until a run goes missing.

**Kernel, from the production spike (2026-11-26)**
- `@onkernel/sdk@0.154.0` runs in the deployed Durable Object. `playwright.execute` works both when the SDK routes it to the browser's `base_url` (`https://prod-iad-<host>.kernel.sh:8443/browser/kernel`), which it caches from a `create` or `retrieve` response in the same client, and through `api.onkernel.com` from a fresh client. `KERNEL_BROWSER_ROUTING_SUBRESOURCES` can stay unset.
- A `playwright.execute` call wakes a browser in standby and restarts its timeout. A browser created with `timeout_seconds: 30` answered after 20 s idle (707 ms), and again 28 s after that, which is past the point where an unrestarted timeout deletes it (445 ms). It was still live.
- A failed script comes back as HTTP 200 with `success: false`, `error`, and `stderr`. The tool must read `success`.
- Refs from `page.ariaSnapshot({ mode: "ai" })` look like `f1e7`. A ref resolves with `page.locator("aria-ref=f1e7")` in the next request, and still resolves after a sibling is added. After the node is replaced, the ref waits for its full timeout and fails, and a new snapshot gives the same element a new ref. A tool that takes a ref must use a short timeout and turn that failure into "snapshot again".
- Production timings: create 409 ms, `goto` and title 2,111 ms, warm `return 1` 295 to 298 ms, `ariaSnapshot` 371 to 401 ms, delete 260 ms.

Baselines for S8 and S9, measured under `wrangler dev`:

| Path | Samples | Range (ms) |
|---|---|---|
| Kernel `playwright.execute`, goto and title | 6 | 1612 to 2499 |
| Open a CDP socket to Kernel | 6 | 1200 to 1574 |
| Sandbox cold start and first exec | 3 | 483 to 499 |
| Sandbox warm exec | 3 | 55 to 62 |

## Steps

Unit tests run on workerd with `@cloudflare/vitest-plugin` and Pi's faux model. They assert what an owner could observe.

### S5. Approvals and audit log (done, awaiting the owner's review)

Built and proved in production. The git history holds the evidence. Telegram webhook wall time in production, 7 owner messages measured with `wrangler tail`: 799 to 964 ms, p95 964 ms (nearest rank), with 2 to 6 ms of CPU. The rest is waiting on D1, the Durable Object call and the `sendChatAction` request. That split is inferred, not measured.

### S6. Vault (done, awaiting the owner's review)

Built and proved in production. The git history holds the evidence. What S8 and S9 build on:

- `Vault` in `src/agent/vault/vault.ts` is reached through `deps.vault` in tools. `openSecret(name, { kind: "browser" | "sandbox", origin })` returns the decrypted payload, or refuses an origin off the item's allowlist and an item with no origins. `scripts/guard.ts` allows `openSecret` only in `src/agent/vault/` and `src/agent/tools/dev.ts`. S8 and S9 each add their one caller to that rule.
- `deps.vault.mask` is the D16 mask. `maskExtension` in `src/agent/vault/hooks.ts` already masks the live output and the result of every registered tool, so new tools need nothing. The sandbox outbound Worker runs outside the Durable Object and must build its own mask from the same `compileMask`.
- Handles are `{{vault:name}}`. Names match `NAME_PATTERN` in `src/agent/vault/parse.ts`. `canonicalOrigin` there is the D14 origin rule.

### S7. Web and Google tools

OpenInstinct is the reference for the tool shapes: `refs/OpenInstinct/agent/tools/{gmail,calendar,contacts}.ts` and `refs/OpenInstinct/agent/lib/google-workspace/`. S7 ports its arguments, limits, and result shapes. S7 differs from OpenInstinct in five places.

| Topic | OpenInstinct | S7 |
| --- | --- | --- |
| Risky calls | Prompt text only. No gate and no audit. | `POLICY` entries (D21). |
| Scheduled runs | Read-only Google tools. | The same tools as chat. The gate covers writes (D21). |
| Tokens | Vercel Connect. | Better Auth on D1 (D19). |
| Untrusted text | A sentence in each description. Redaction for Gmail only. | One wrapper for every source (D20). |
| Tool set | `gmail-update` for labels. No draft tool. Calendar create only. | `gmail_create_draft`, as SPEC asks. No label tool. Calendar create only. |

The tools, with OpenInstinct's limits unless a row says otherwise:

| Tool | Arguments | Result | Risk |
| --- | --- | --- | --- |
| `web_search` | `query` up to 1,000, `maxResults` 1 to 10 | title, URL, date, and highlights for each result | none |
| `web_fetch` | `url`, `https` only | page text, cut to 12,000 characters | audit |
| `gmail_search` | `query` up to 1,000, `maxResults` 1 to 25 | id, thread id, From, To, Subject, Date, `Message-ID`, labels, and a 500-character snippet | none |
| `gmail_read_thread` | `threadId` | the last 20 messages, each with a plain-text body cut to 12,000 characters and a list of attachment names | none |
| `gmail_create_draft` | `to`, `cc`, `bcc`, `subject`, `body`, `threadId?`, `inReplyTo?` | draft id | audit |
| `gmail_send` | the same as `gmail_create_draft`. `to` holds 1 to 20 addresses and `body` up to 20,000 characters | message id and thread id | approve |
| `calendar_list_events` | `calendarId`, `timeMin`, `timeMax`, `maxResults` 1 to 50 | id, status, summary, description, location, start, end, attendees, and link | none |
| `calendar_check_availability` | `calendars` 1 to 10, `timeMin`, `timeMax`, `timezone` | busy periods for each calendar | none |
| `calendar_create_event` | `summary`, `start`, `end`, `timezone`, `attendees` up to 50, `calendarId`, `description?`, `location?` | the event | approve |
| `contacts_search` | `query` up to 200, `pageSize` 1 to 20 | names, email addresses, phone numbers, and organizations | none |

Every text field that another person wrote goes through `untrusted()`. An empty warm-up query runs before `contacts_search`, because the People API builds its search cache on the first call. `calendar_create_event` makes a private, confirmed event and sends invitations only when `attendees` is not empty.

The scopes are `gmail.readonly`, `gmail.compose`, `calendar.events`, `calendar.freebusy`, and `contacts.readonly`. OpenInstinct asks for `gmail.modify`, which also allows label changes and trash. S7 has no tool that needs those.

Two shapes carry the Google state:

```ts
type GoogleLink =
	| { status: "unlinked" }
	| { status: "linked"; accountId: string; email: string; missingScopes: string[] };

type GoogleError = "unlinked" | "relink" | "rate_limited" | "failed";
```

`deps.google.call(url, init)` returns `{ ok: true, value }` with the parsed JSON, or `{ ok: false, error: GoogleError, status?, detail }`, the same result shape as the Exa client. The page needs `accountId` for Better Auth's `/unlink-account`. On a 401 it forces one refresh and repeats the call once. A second 401, a missing refresh token, and a 403 for a missing scope all become `relink`. Each tool turns `unlinked` and `relink` into an error result that holds the settings link, `${appUrl}/settings`. The model passes that link to the owner. Nothing parks, and no card opens.

#### S7a. Web tools (done)

Built and proved in production. `src/integrations/exa.ts` holds the Exa client, the only reader of `EXA_API_KEY`. `untrusted()` and `UNTRUSTED_RULE` are in `src/agent/tools/untrusted.ts`. `src/integrations/` is the edge for outside services: the guard allows `fetch` and JSON parsing there, and tools may not import it. `src/agent/tool-timing.ts` logs `{"tool","ms"}` for every tool call, read with `wrangler tail`.

Perf baseline, one `web_search` call in production, 6 samples: 845, 1085, 1264, 1356, 1375, 1460 ms. A later run fails above 2,920 ms.

#### S7b. Google link and read tools (done)

Built and proved in production. `src/integrations/google.ts` holds `googleClient(env, userId)`, the only caller of `getAccessToken` and `refreshToken`; the shared shapes are in `google-types.ts`. `googleFailure` in `src/agent/tools/google-result.ts` turns `unlinked` and `relink` into the settings link. `gmail.ts` and `calendar.ts` hold the read tools that S7c adds to. The Settings tab is `web/src/settings.tsx`, and `/api/google` returns the `GoogleLink`. The Google test fakes the token endpoint and links through the real `link-social` and callback routes, so S7c tests start linked the same way.

Perf baseline, one `gmail_search` call with 10 results in production, 6 samples: 874, 903, 952, 956, 1022, 1260 ms. A later run fails above 2,520 ms.

#### S7c. Google write tools (done, reviewed)

Built and proved in production. `gmail_create_draft` and `gmail_send` are in `src/agent/tools/gmail.ts`, and `calendar_create_event` is in `calendar.ts`. The Telegram approval of a request past the 3,000-character cut links to the web card and has no buttons (D23). In production, an email to the owner was approved on Telegram and arrived. An event was approved on the web card and appeared in Google Calendar under its memoized id. A routine saved a draft reply in the email's thread without an approval.

Gmail replaces the `Message-ID` header of a message sent through the API with its own, so the memoized `Message-ID` of D22 does not survive a send. Nothing relies on it.

Review: the owner approved the email card and the event card on 2026-11-26, as canonical JSON. D21 stands, so routines can ask to send.

### S8. Browser

S8 ports OpenInstinct's browser design: `refs/OpenInstinct/agent/tools/run_browser.ts`, `agent/subagents/browser-agent/`, and `agent/instructions/content/worker-coordination.md`. The main agent is the coordinator. It gives one bounded assignment to a browser worker and reads back a structured result. Only the worker has browser tools, and the worker never messages the owner.

```
owner ─ chat or routine conversation (coordinator)
           └─ run_browser({ message, taskId? })          parks until the worker settles
                 └─ worker conversation, mode "browser"   one per taskId, keeps its context
                       ├─ manage_browsers, playwright_execute, browser_*, computer_action
                       ├─ vault_list, fill_from_vault
                       ├─ capture_browser_image ─> R2 ─> /artifacts/:id
                       ├─ request_approval ─> approval gate ─> owner
                       └─ complete_browser_task({ status, message, images })
```

The coordinator's tool:

| Tool | Arguments | Result | Risk |
| --- | --- | --- | --- |
| `run_browser` | `message`, `taskId?` | `taskId`, `status` (`success` or `failure`), `message`, and up to 4 `images` | none |

The worker's tools, with OpenInstinct's names, arguments, and limits:

| Tool | Arguments | Backend | Risk |
| --- | --- | --- | --- |
| `manage_browsers` | `action` (`create`, `update`, `list`, `get`, `delete`), `save_changes?`, `session_id?`, `start_url?`, `timeout_seconds?` 900 to 259,200, `viewport_width?`, `viewport_height?` | Kernel browsers and the owner's profile | audit for `create` |
| `playwright_execute` | `session_id`, `code`, `timeout_sec` up to 20 | Kernel `playwright.execute` | none |
| `browser_snapshot` | `session_id`, `ref?` | accessibility tree with refs | none |
| `browser_text` | `session_id`, `ref?` | page text | none |
| `browser_find` | `session_id`, a text or role query | matching refs | none |
| `browser_wait_for` | `session_id`, a text, URL, title, value, or element condition | waits, then reports | none |
| `browser_act` | `session_id`, 1 to 8 ref steps | runs the steps within 8 seconds, returns the next state cut to 4,000 characters | none |
| `computer_action` | `session_id`, 1 to 20 actions: `click_mouse`, `move_mouse`, `type_text`, `press_key`, `scroll`, `drag_mouse`, `set_cursor`, `sleep` up to 2,000 ms, `write_clipboard`, `read_clipboard`, `screenshot`, `get_mouse_position` | Kernel computer controls | none |
| `capture_browser_image` | `session_id`, `label`, `source` (`viewport`, `full_page`, `element`, `image_resource`) | a private image in R2 | none |
| `vault_list` | none | the tool S6 built. OpenInstinct calls it `list_vault`. | none |
| `fill_from_vault` | `browserSessionId`, `handle` | fills the form that holds the focused control. Returns `filledClaims`, `kind`, `origin`, `success`. | audit |
| `request_approval` | `site`, `action`, `details`, `total?` | parks on the owner's decision | approve |
| `complete_browser_task` | `status`, `message`, `images` up to 4 | ends the assignment | none |

OpenInstinct takes the five `browser_*` tools and `playwright_execute` from `@onkernel/browser-loop`, which needs Node, `sharp`, and a CDP socket. S8 writes them again as fixed scripts sent through `playwright.execute`. Refs come from `page.ariaSnapshot({ mode: "ai" })`, and a later call finds the element with `page.locator("aria-ref=...")`. S8b copies the argument schemas from the `@onkernel/browser-loop@0.12.0` tool declarations.

S8 keeps five differences from OpenInstinct. Each one is already built or is forced by the platform.

| Topic | OpenInstinct | S8 | Why |
| --- | --- | --- | --- |
| Consequential actions | The worker stops and reports. The coordinator asks in chat and resumes the worker with the authorization as text. | The worker calls `request_approval`, and the owner taps **Approve** or **Deny**. | SPEC requires a tap that covers the exact action. The gate and its cards exist. |
| Vault origins | One saved origin per login. A card fills on any origin. | The D14 allowlist for every kind. | S6 built it. |
| Autofill transport | A CDP socket from the server. | The same steps inside one `playwright.execute` script (D27). | A socket pins the Durable Object. |
| Live view | The Kernel URL passes through both models to the user. | The worker reports that takeover is needed. The coordinator sends `${appUrl}/browser` (D30). | The URL cannot be revoked. |
| A message during a task | The coordinator stays free and can cancel the worker. | The message waits until the worker settles. The owner stops a task with **Stop** on the Browser tab. | D18. A parked tool call keeps its conversation busy. |

S8 leaves out `fill_from_link`, the address and contact vault kinds, and the per-event trace timeline. Personal Info covers names and addresses, and the worker recalls it.

Rules:

- A worker conversation is an ordinary conversation that a `browser_tasks` row points to, as a routine's conversation is. `modeOf` returns `"browser"` for it. `MODES.browser` lists the worker tools and recalls only Personal Info. `run_browser` leaves the `chat` and `routine` lists unchanged otherwise, and no browser tool is in them.
- `run_browser` creates the row and the conversation on its first call, submits `message` with `notify`, and parks on `SubmissionSettled`. A call with a known `taskId` submits to the same conversation, so the worker keeps its context and its browser. The tool is `replay: "safe"`, and the request id is `browser:{tool task id}`.
- The result is the row that `complete_browser_task` wrote. A worker that settles without it gives `failure` with its final text. A `message` must start with `Task:` and at most 10 words, which becomes the row's title.
- The worker runs on `BROWSER_MODEL`, which defaults to `MODEL`. OpenInstinct uses a smaller model for the worker.
- Browsers start read-only on the owner's profile, so tasks can run in parallel. A login needs a browser created with `save_changes: true`. One such writer exists at a time, enforced by a partial unique index on `browser_sessions`, with Kernel's list of active browsers as the check for orphans. The worker deletes the writer after sign-in, and the delete saves the profile.
- Every tool that takes a session id first checks that `browser_sessions` holds it for this worker's task.
- Every browser is created with `stealth: true`, headful, with no telemetry. The page URL in each tool result gives the visited domains for the task row.
- Every text result goes through `untrusted(origin, text)`. `maskExtension` replaces vault values in tool output with their handles.
- `fill_from_vault` reads the origin of the frame that holds the focused control and calls `openSecret(name, { kind: "browser", origin })`. A login needs a writable browser. The fill tags every input in the form with `data-vault-secret`. Every screenshot, from `computer_action` or `capture_browser_image`, runs between two scripts that add and remove a style that hides `[data-vault-secret]` and password inputs. The remove runs after a failure too.
- A task ends `cancelled` when the owner presses **Stop**. `run_browser` then returns `failure`, and its `cancel` hook aborts the worker conversation and deletes the task's browsers.

The worker's prompt is `browser-agent/instructions.md` with the Link section removed. The coordinator gets `worker-coordination.md` and the routing rules from `interactive.md`: use `web_search` and `web_fetch` first, never browse a general search engine, treat a sign-in form with no saved login as `request_vault_setup`, ask for a one-time code in chat, and offer takeover only for a CAPTCHA, 3-D Secure, a passkey, or a push approval. One paragraph changes. Before a purchase, a message to another person, a destructive change, or another consequential action, the worker calls `request_approval` with the site, the action, and the terms. For a purchase the terms are the merchant, item, quantity, option, and total. An approval covers that total or a lower one. A higher total or a changed term needs a new call.

```ts
type BrowserTask = {
	id: string;
	conversationId: ConversationId;
	title: string;
	status: "running" | "success" | "failure" | "error" | "cancelled";
	message: string | null;
	images: string[]; // browser_images ids, at most 4
	domains: string[];
	startedAt: number;
	completedAt: number | null;
};

type BrowserSession = {
	id: string; // Kernel session_id
	taskId: string;
	writer: boolean;
	status: "open" | "closed";
	openedAt: number;
};

type BrowserImage = {
	id: string;
	taskId: string;
	label: string;
	mediaType: string;
	byteSize: number;
	sha256: string;
	key: string; // R2 key, browser-images/{id}
	source: "viewport" | "full_page" | "element" | "image_resource";
};
```

Migration 5 adds `browser_tasks`, `browser_sessions`, and `browser_images`. The Kernel profile name is `pda-` plus the first 40 hex characters of the SHA-256 of the user id.

#### S8a. Worker, `run_browser`, and the Kernel session (review-gated)

- [x] Depends on: nothing left to build. The owner set `KERNEL_API_KEY` in production on 2026-11-26, after the spike found it missing.
- [ ] Files: `package.json` (`@onkernel/sdk@0.154.0`), `src/integrations/kernel.ts`, `src/agent/browser/tasks.ts`, `src/agent/browser/sessions.ts`, `src/agent/tools/run-browser.ts`, `src/agent/tools/browser-worker.ts`, `src/agent/db.ts` (migration 5), `src/agent/modes.ts` (`browser` mode, `run_browser` in the shared list), `src/agent/harness.ts` (`modeOf`, the worker and coordinator prompts, `deps.browser`), `src/agent/approvals/policy.ts` (`request_approval: "approve"`, `manage_browsers: "audit"`), `src/worker.ts` (`/api/browser`, `/api/browser/live-view`, `/api/browser/stop`), `web/src/browser.tsx`, `web/src/app.tsx` (Browser tab), `scripts/guard.ts` (`KERNEL_API_KEY` and the SDK import only in `kernel.ts`), `wrangler.jsonc` (`BROWSER_MODEL`), `test/browser.test.ts`, `test/pi-proofs.test.ts`, `test/helpers.ts` (the fake Kernel).
- [x] Prove first, in `test/pi-proofs.test.ts`: a second `run_browser` call with the same `taskId` reaches the same conversation, and the worker's model input holds its earlier turns. A `run_browser` call survives an eviction while parked. An approval that parks the worker leaves the coordinator parked and resumes both.
- [x] Spike first, as one production commit that calls Kernel from the deployed DO and logs the answers. Does `playwright.execute` through the SDK work, or must `KERNEL_BROWSER_ROUTING_SUBRESOURCES` be empty so that calls stay on `api.onkernel.com`? Does a `playwright.execute` call wake a browser in standby? Does a ref from one request resolve in the next? Record the answers under "Facts the steps left rely on".
- [ ] Change: the Kernel client with `maxRetries: 0` on `playwright.execute` and `computer.batch`. The `browser` mode and the worker conversation. `run_browser`, `manage_browsers`, `playwright_execute`, `request_approval`, and `complete_browser_task`. The Browser tab lists running tasks with their titles, each with **Take over**, which opens a minted `control` live view URL with a 10-minute lifetime in a new tab, and **Stop**. All three routes reject a request without the owner's session.
- [ ] Unit, with Kernel faked at `fetch`:
  - The coordinator's tool list holds `run_browser` and no other browser tool. The worker's list holds no `send_message`, memory, routine, Gmail, or calendar tool.
  - `run_browser` returns the worker's `status` and `message`. A worker that never calls `complete_browser_task` gives `failure`.
  - A second call with the `taskId` reuses the worker and its open browser.
  - `manage_browsers` refuses a second writer and refuses a session id that belongs to another task.
  - `request_approval` pauses the worker. The DO is evicted. An approval resumes it, and the result names the approved terms. A denial tells the worker to stop.
  - A message that the owner sends during a task gets its reply after `run_browser` returns.
  - **Stop** ends the task `cancelled` and deletes its browser.
  - No tool result and no history entry holds a Kernel live view URL.
- [ ] Live, in production: ask in web chat for the top story title on `https://news.ycombinator.com`. Pass: the reply names a story on the page, the Browser tab showed the task while it ran, and the Kernel dashboard shows no active browser afterward. Ask the agent to post a comment on a test page with a form. Pass: Telegram shows the site, the action, and the text before anything is posted. Start a task that stays on `https://example.com`, press **Take over**, click in the page, and press **Stop**.
- [ ] Live, routine: a routine runs a browser task and reports the result on Telegram with nobody in the chat.
- [ ] Perf: `playwright_execute` wall time for a script that returns `1`, from the `tool-timing` log in production, 6 samples. This run is the baseline, because the S1 number (1,612 to 2,499 ms) includes a page load and ran under `wrangler dev`. A later run fails above 2 times the baseline's maximum.
- [ ] Review: the owner checks the Browser tab, the takeover, and the `request_approval` card in production before S8b starts.

#### S8b. Ref tools and computer actions

- [ ] Depends on: S8a.
- [ ] Files: `src/integrations/kernel.ts`, `src/integrations/kernel-scripts.ts`, `src/agent/tools/browser-worker.ts`, `src/agent/modes.ts`, `test/browser.test.ts`.
- [ ] Change: `browser_snapshot`, `browser_text`, `browser_find`, `browser_wait_for`, `browser_act`, and `computer_action`. Each script is a string constant that takes one JSON argument. `browser_act` drops any `expect` and `timeout_ms` from its steps, as OpenInstinct does, and reports `dispatched`, `uncertain`, or `not_dispatched`. A `computer_action` screenshot reaches the model as an image part.
- [ ] Unit: a stale ref returns an error that tells the worker to snapshot again. `browser_act` rejects a ninth step. `computer_action` rejects a `sleep` above 2,000 ms and a twenty-first action. A snapshot that holds a vault value reaches the model with the handle, inside `<untrusted>`.
- [ ] Live, in production: a task on a page where `playwright_execute` is told not to be used. Pass: the worker finishes it with `browser_snapshot` and `browser_act`, and `wrangler tail` shows both.
- [ ] Perf: `browser_act` with one click, 6 samples, failing above 2 times the S8a baseline's maximum plus 1,000 ms for the next-state snapshot.

#### S8c. Vault autofill and screenshot masking

- [ ] Depends on: S8b, for the `computer_action` screenshot.
- [ ] Files: `src/agent/tools/browser-worker.ts`, `src/integrations/kernel-scripts.ts`, `src/agent/approvals/policy.ts` (`fill_from_vault: "audit"`), `src/agent/modes.ts` (`vault_list` and `fill_from_vault` in `browser`), `scripts/guard.ts` (`openSecret` also in `src/agent/tools/browser-worker.ts`), `test/browser.test.ts`.
- [ ] Change: `fill_from_vault` as two requests. The probe reads the focused control's frame origin, classifies the form's controls, and tags them. It holds no secret. The fill runs after `openSecret` accepts that origin, checks `self.origin` again in the frame, and writes. Port the control rules from `lib/autofill/login.ts` and `native.ts`: a login never fills `autocomplete="new-password"` or `"one-time-code"`, and a card maps to the `cc-*` tokens. A note fills the focused control. The mask wraps every screenshot.
- [ ] Unit:
  - A focused frame whose origin is off the allowlist is refused, and no second request is sent. The same holds when the top page's origin is on the allowlist and the frame's is not.
  - A login on a read-only browser is refused with the instruction to create a writer.
  - The result, the history, the audit row, and the logs hold no value. The fake Kernel is the only place the value appears.
  - The create request carries no telemetry.
  - `browser_snapshot` and `browser_text` after a fill hold the handle or nothing for the tagged fields.
  - A screenshot sends the add-mask script before the capture and the remove-mask script after it, also when the capture fails.
- [ ] Live, in production: store a login for `https://the-internet.herokuapp.com` with its public test account. Ask the agent to log in there. Pass: the reply reports the secure area, with no approval card. Ask for a screenshot of the login form after a fill. Pass: the password field is covered. Start a new task that opens `/secure`. Pass: the page loads without a login, so the profile kept the cookie.
- [ ] Perf: `fill_from_vault`, 6 samples. It makes two requests, so a run fails above 4 times the S8a baseline's maximum.

#### S8d. Browser images (review-gated)

- [ ] Depends on: S8a. It can run beside S8b and S8c.
- [ ] Files: `src/agent/tools/browser-worker.ts`, `src/agent/browser/images.ts`, `src/worker.ts` (`/artifacts/:id`), `src/agent/reply.ts` and `src/channels/` (Telegram `sendPhoto` and `sendMediaGroup`), `web/src/app.tsx` (render `![label](/artifacts/id)`), `test/browser.test.ts`, `test/telegram.test.ts`.
- [ ] Change: `capture_browser_image` reserves a `browser_images` row under the memoized id, captures, checks the media type, and writes the bytes to R2 with their SHA-256. `image_resource` downloads through `browsers.fetch`, so the profile's cookies apply. The coordinator passes each image on as `![label](/artifacts/id)`. The Telegram reply removes those references and attaches the images, at most 4, as one group. `/artifacts/:id` needs the owner's session.
- [ ] Unit: a capture stores one object, also when the tool reruns. `/artifacts/:id` returns 401 without a session. A reply with two references sends one media group and text without the references. A fifth image is rejected. An image id that no row holds is dropped from the reply.
- [ ] Live, in production: ask on Telegram for a photo of a named product on a shop page. Pass: the photo arrives as an image, and the same reply in web chat shows it inline.
- [ ] Perf: `capture_browser_image` for a viewport, 6 samples, failing above 3 times the S8a baseline's maximum.
- [ ] Review: the owner checks image delivery on Telegram and the web before S10 starts.
- [ ] README limits. The worker decides when an action is consequential, as in OpenInstinct, so `request_approval` is a rule in its prompt and not a guard in code. `playwright_execute` runs code that the model writes, so a page that tricks the worker can make it read a filled field. The mask covers the value in its plain, JSON, URL, hex, and base64 forms and no others. A vault value passes through Kernel's API inside a script.

### S9. Sandbox

- [ ] Files: `src/sandbox/`, `src/agent/tools/sandbox.ts`, `wrangler.jsonc`, `package.json` (`@cloudflare/sandbox@1.0.3`, the version the Dockerfile's shim image pins).
- [ ] Change: one sandbox per owner. Tools for exec, read, write, and expose port. Backup and restore (D11). Egress (D9, D10). No model key in the image, the environment, or the outbound path.
- [ ] Unit: try the real container in the test pool first, and fall back to faking it behind `exec`. A blocked host returns 403, `sandbox_allow_host` pauses for approval, a handle in a header is swapped only for an origin on the secret's allowlist, a response that echoes the swapped header reaches the sandbox with the handle, and the container environment holds no secret.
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

1. **The allowlist as the approval (D13).** SPEC no longer asks before each use of a vault secret. The other choice is a tap for every login, which stops unattended routines. The owner can reverse this in the S6 review, before S8 builds on it.
2. **What `send_message` can reach.** A bot can message only a user who started it, so on Telegram the only recipient is the owner. Messaging anyone else means Gmail until another channel exists. The recommendation is to accept that and keep the risk rule in `policy.ts` for later channels.
3. **Gmail label changes and calendar edits.** OpenInstinct has `gmail-update` (archive, read, star). SPEC lists read, draft, and send, so S7 leaves it out. Adding it later needs the `gmail.modify` scope and a relink. The same holds for editing or deleting a calendar event. The recommendation is to ship S7 without them and decide after a week of use.
4. **The cost of matching OpenInstinct (D8, D28).** The earlier design refused a submit control in code and showed the owner the form before it was sent. The worker now runs model-written code, so the worker's prompt decides when to call `request_approval`. A page that tricks the worker can make it act without asking. The owner accepted this on 2026-11-27. The earlier design stays the fallback if a week of use shows a missed approval.
5. **Messages during a browser task.** OpenInstinct's coordinator stays free while the worker runs. Here a message waits until the worker settles, and **Stop** on the Browser tab ends a task. The other choice makes `run_browser` return at once and deliver the result as a new input, which needs a second path for routines. The recommendation is to ship the parked call and measure how long tasks take.
6. **The worker's model.** `BROWSER_MODEL` defaults to `MODEL`. OpenInstinct runs the worker on a smaller, faster model. The recommendation is to start on the default and try a smaller model once S8b works.

## Unproven

- That an unverified OAuth app in production status keeps its refresh token past 7 days with the restricted Gmail scopes (S7b). Production is in Testing status today, so the owner relinks every 7 days until the app is published.
- That Exa's `/contents` call cannot be used to carry text out. A fetched URL can hold any text the model can read. The `audit` row records it and nothing blocks it (D21).
- That the worker calls `request_approval` before every consequential action. Nothing in code checks it (D28).
- That the mask stops a value that model-written code reads from a filled field and re-encodes (S8c).
- That Kernel's audit log does not keep the `code` body of a `playwright.execute` request. The docs say telemetry stores it and say nothing about the audit log (D27).
- That `update_id` alone is a safe dedupe key. Telegram picks the next id at random after a week with no updates. Keying on `update_id` plus `message_id` would close it. S5 left this open.
- That an approval message hit by a Telegram 429 reaches the owner. The gate records the send as `failed` and does not retry it, so the web card is the only notice. S10 should retry it.
- One-click deploy with a container (S10).
- That the outbound Worker can mask a streamed response body without buffering it whole. A value can span two chunks (S9).
