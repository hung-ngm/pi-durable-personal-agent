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
     │   ├─ S8 browser                     review-gated
     │   └─ S9 sandbox
     └─ S7 web and Google tools
         S7a web tools ─ S7b Google link and read tools ─ S7c Google write tools
S10 activity page, README, deploy button   after S5 to S9
```

S7, S8, and S9 touch disjoint files and can run in parallel. S7a, S7b, and S7c land in that order. A review-gated step deploys like any other, and the next step waits for the owner's review of the production result.

## Decisions for the steps left

The numbers match earlier commits. Rows for built decisions are gone.

| # | Decision | Why | Rejected |
| --- | --- | --- | --- |
| D6 | One `audit` table is both the audit log and the side-effect intent log. A row is inserted as `started` before the call. A `started` row found again for the same memo key means a crash mid-call, and it becomes `outcome_unknown`. | The audit row and the intent row are the same fact. | Two tables that must stay in sync. |
| D8 | The model gets structured browser actions (navigate, snapshot, click, type, submit, fill_from_vault, screenshot), run through Kernel's HTTPS `playwright.execute`. | Arbitrary code cannot be classified as risky. An open CDP socket pins the DO and keeps the browser billing. | `@onkernel/browser-loop`. It needs Node and `sharp`. |
| D9 | Vault values never enter the sandbox. Sandbox code sends the handle in a request header, and the outbound Worker swaps in the value only for an origin on that secret's allowlist. It runs `mask()` over the headers and body of the response to a swapped request. | A vault secret must never appear in the sandbox. A host that echoes request headers would otherwise put the value in stdout, `/workspace`, and the R2 backup. | Secrets as sandbox environment variables. |
| D10 | A new sandbox host is approved through a gated tool, `sandbox_allow_host`. Egress to an unknown host fails fast with 403. | One approval mechanism. | Holding the outbound request open until the owner answers. |
| D11 | Sandbox files persist by `DirectoryBackup` of `/workspace` to R2. | Container snapshots expire after 30 days and never pick up a new image. | Snapshots as the only durable layer. |
| D12 | A handle becomes a value in two sinks only: browser `fill_from_vault` and the sandbox outbound header swap. `openSecret(name, sink)` in `src/agent/vault/` is the only function that decrypts for use, and `scripts/guard.ts` allows only those two callers plus the localhost dev tool. | OpenInstinct never puts a value in a tool argument or result (`refs/NOTES.md`, surprise 3). A handle substituted into any argument would let an injected `send_email` carry a secret out. | Substituting `{{vault:name}}` in every tool argument. |
| D13 | The allowlist is the approval. `fill_from_vault` is `"audit"` in `POLICY`, not `"approve"`. The sandbox header swap is no tool call, so the outbound Worker writes its own `audit` row, as the Telegram send does. | The approval hash covers `{tool, args}`, and a browser session id changes each task, so every login would need a tap and routines would stall. The value can only reach an origin the owner chose. | Approving each use. Remembered approvals per secret and origin, a second mechanism. |
| D14 | One allowlist per secret, a sorted list of exact origins (`https://host[:port]`, no wildcards, `https` only). The browser compares the origin of the frame that receives the value. The sandbox compares the request origin. | One rule for both sinks. An iframe from another origin on an allowlisted page must not receive the value. | Host suffix matching. Separate browser and sandbox lists. |
| D19 | Google tokens stay in Better Auth's `account` table in D1, encrypted with `account.encryptOAuthTokens`. `src/integrations/google.ts` is the only caller of `auth.api.getAccessToken` and `auth.api.refreshToken`, and it passes `userId` with no headers. Tools receive `deps.google`, which takes a URL and returns parsed JSON. | Better Auth already refreshes and stores tokens. A tool that never holds a token cannot print one. | A token table in the Durable Object. The `googleapis` SDK, which OpenInstinct uses with Vercel Connect. |
| D20 | Third-party text reaches the model through one function, `untrusted(source, text)` in `src/agent/tools/untrusted.ts`. It runs OpenInstinct's redaction patterns, cuts the text to a limit, and wraps it in `<untrusted source="...">`. One persona paragraph says that such text is data. | OpenInstinct repeats "treat as untrusted" in five tool descriptions and redacts only Gmail. One function covers web pages, email, events, and contacts. | A warning sentence in each tool description. |
| D21 | `gmail_send` and `calendar_create_event` are `"approve"`. `gmail_create_draft` and `web_fetch` are `"audit"`. Every other S7 tool reads only and has no `POLICY` entry. Chat and routine conversations get the same S7 tools. | OpenInstinct has no gate, so it gives scheduled runs read-only Google tools. Our gate asks the owner, so a routine can ask to send. A draft lets a routine prepare mail overnight without an approval that expires. `web_fetch` can carry model-readable text to any host, so it leaves a trail. | Read-only routines. Approving drafts. |
| D22 | Each Google write takes its id from `api.memo`. The calendar event id is 32 hex characters, and a 409 on insert means the event exists, so the tool fetches it. The Gmail `Message-ID` is `<pda-{id}@{EMAIL_FROM domain}>`. Both tools keep `replay: "unsafe"`. | OpenInstinct derives the same ids from `session:callId`. `api.memo` is this repository's form of that key. | `replay: "safe"` for the calendar tool. A rerun passes the gate again, and that path is unproven. |
| D23 | A Telegram approval message carries buttons only when it shows every argument. Above the 3,000-character cut it carries a link to the web card and no buttons. | An approval covers the exact action the owner saw. A long email body is cut today, and the buttons still work. | A cap on the email body. |

New DO tables: `browser_sessions`, `sandbox_sessions`, `sandbox_hosts`. Each one is a new entry in `MIGRATIONS`.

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
	| { status: "linked"; email: string; missingScopes: string[] };

type GoogleError = "unlinked" | "relink" | "rate_limited" | "failed";
```

`deps.google.call(url, init)` returns the parsed JSON or throws a `GoogleError`. On a 401 it forces one refresh and repeats the call once. A second 401, a missing refresh token, and a 403 for a missing scope all become `relink`. Each tool turns `unlinked` and `relink` into an error result that holds the settings link, `${appUrl}/settings`. The model passes that link to the owner. Nothing parks, and no card opens.

#### S7a. Web tools

- [ ] Depends on: S5, `EXA_API_KEY` set with `wrangler secret put`.
- [ ] Files: `src/integrations/exa.ts`, `src/agent/tools/{web,untrusted}.ts`, `src/agent/approvals/policy.ts`, `src/agent/modes.ts`, `src/agent/harness.ts`, `scripts/guard.ts`, `test/web.test.ts`.
- [ ] Change: `web_search` calls Exa `/search` and `web_fetch` calls Exa `/contents`, so the Worker never opens a URL that the model chose. Add `untrusted()` with the redaction patterns from `refs/OpenInstinct/agent/lib/google-workspace/gmail.ts:245-265` and the persona paragraph (D20). `scripts/guard.ts` allows `EXA_API_KEY` only in `src/integrations/exa.ts`.
- [ ] Unit, with Exa faked at `fetch`: the model's view of a search holds the highlights inside `<untrusted>`. A page that holds `sk-proj-...` and a six-digit code reaches the model with both replaced. `web_fetch` writes one `audit` row with the URL. A URL that is not `https` returns an error and sends no request. An Exa 429 returns an error result.
- [ ] Live: ask in chat for a fact from this week and get an answer that names its source URL.
- [ ] Perf: wall time of one `web_search` tool call in production, from `wrangler tail`, 6 samples. The first run sets the baseline. A later run fails above 2 times that number.

#### S7b. Google link and read tools

- [ ] Depends on: S7a, a Google OAuth client with the redirect URI `${BETTER_AUTH_URL}/api/auth/callback/google`, `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` set.
- [ ] Files: `src/auth/options.ts`, `src/integrations/google.ts`, `src/agent/tools/{gmail,calendar,contacts}.ts`, `src/agent/harness.ts`, `src/agent/modes.ts`, `src/worker.ts` (`/api/google`), `web/src/settings.tsx`, `scripts/guard.ts`, `test/google.test.ts`. A D1 migration only if `scripts/auth-migration.ts` reports a schema change.
- [ ] Change: add the `google` provider with `accessType: "offline"`, `prompt: "select_account consent"`, `disableSignUp: true`, and the scopes above. Set `account.encryptOAuthTokens: true` and `account.accountLinking.allowDifferentEmails: true`, because the owner's Gmail address can differ from `OWNER_EMAIL`. Add `/api/auth/link-social`, `/api/auth/callback/google`, and `/api/auth/unlink-account` to `AUTH_ROUTES`. `/api/auth/sign-in/social` stays a 404. Build `deps.google` (D19) and the four read tools and `contacts_search`. The Settings tab shows the `GoogleLink` and has **Link Google** and **Unlink** buttons.
- [ ] Unit, with Google faked at `fetch`, the token endpoint included: `deps.google` gets a token from a Durable Object with no session. This test runs first, because Better Auth 1.7.28 allows that path in source (`api/routes/account.mjs:313`) and nothing has run it. An expired token refreshes once and the call succeeds. Two 401 responses give a result that holds the settings link. Each read tool runs with no approval and no `audit` row. An email body with a card number reaches the model redacted and inside `<untrusted>`. `/api/google` rejects a request without the owner's session and never returns a token. `/api/auth/sign-in/social` returns 404.
- [ ] Live: link the account in production, then ask for today's events and the newest email from one sender. Unlink, ask again, and get the settings link.
- [ ] Perf: wall time of one `gmail_search` tool call with 10 results, measured as in S7a. `gmail_search` sends one list request and one metadata request for each result, so the number grows with `maxResults`.
- [ ] Risk: with the OAuth consent screen in Testing status, a refresh token likely expires after 7 days. The README must say so and name the fix, which is to publish the app without verification.

#### S7c. Google write tools (review-gated)

- [ ] Depends on: S7b.
- [ ] Files: `src/agent/tools/{gmail,calendar}.ts`, `src/agent/approvals/policy.ts`, `src/agent/modes.ts`, `src/agent/user-agent.ts` (`approvalText`), `test/google.test.ts`.
- [ ] Change: `gmail_create_draft`, `gmail_send`, and `calendar_create_event` with the ids of D22 and the `POLICY` entries of D21. Header values lose line breaks before they enter the RFC 822 message. A Telegram approval message above the cut links to the web card and has no buttons (D23).
- [ ] Unit: `gmail_send` pauses, and no request reaches Google before the approval. After an approval the fake receives one send whose recipients, subject, and body equal the arguments on the card. A denied send reaches Google zero times and writes a `blocked` row. `gmail_create_draft` runs with no approval and writes one `audit` row. A second `calendar_create_event` insert that gets a 409 returns the existing event. A subject that holds `\r\nBcc: x@example.com` adds no header. A send with a 5,000-character body produces a Telegram message with a link and no buttons. A routine that calls `gmail_send` pauses and leaves the main chat free.
- [ ] Live: ask for an email to yourself, approve it on Telegram, and find it in the inbox. Ask for a calendar event tomorrow, approve it on the web card, and find it in Google Calendar. Ask a routine to draft a reply, and find the draft.
- [ ] Perf: none beyond S7b. The write tools send one request each.
- [ ] Review: the owner reads one approval card for an email and one for an event before S10 builds on them. The card shows canonical JSON today.

### S8. Browser (review-gated)

- [ ] Files: `package.json` (`@onkernel/sdk@0.154.0`), `src/integrations/kernel.ts`, `src/agent/tools/browser.ts`, `web/` (live view link).
- [ ] Change: one Kernel profile per owner and the D8 actions. Submit and purchase are risky. `fill_from_vault` takes a handle and the origin the model expects. The server reads the origin of the focused frame, requires it to equal that argument, and calls `openSecret` with the `browser` sink (D12, D14). The fill script checks `self.origin` again before it writes. Every input in the filled form is tagged, masked in every screenshot, and left out of every snapshot, as are password inputs. A live view link lets the owner take over.
- [ ] Unit: with Kernel faked at `fetch`, autofill refuses an origin off the allowlist and a frame whose origin differs from the page's. A snapshot of a filled form holds no value. A screenshot request carries the mask style whenever a filled field exists. Submit pauses for approval, and a click on a plain link does not.
- [ ] Live: log in to a test site with a vault login, close the session, start a new task, and confirm the login persisted. Open the live view.
- [ ] Perf: one action round trip, failing above 2x the baseline.
- [ ] README limit: submit detection classifies the target element on the host. It is a guard, not a proof.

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
4. **Writes from routines (D21).** A routine can ask to send an email, and the request expires after 30 minutes. The other choice is OpenInstinct's rule, read-only routines. The owner can reverse this in the S7c review.

## Unproven

- That `auth.api.getAccessToken` with a `userId` and no headers works inside the Durable Object on Better Auth 1.7.28. The source allows it. The first S7b test runs it.
- That linking through `/api/auth/link-social` works while `/api/auth/sign-in/social` returns 404 (S7b).
- That Gmail drops a second message with the same `Message-ID`. Nothing retries a send, so S7 does not rely on it (D22).
- That an unverified OAuth app in production status keeps its refresh token past 7 days with the restricted Gmail scopes (S7b).
- That Exa's `/contents` call cannot be used to carry text out. A fetched URL can hold any text the model can read. The `audit` row records it and nothing blocks it (D21).
- A CDP WebSocket on port 8443 from a deployed DO. Local workerd does not apply Cloudflare's outbound port rules (S8).
- That `update_id` alone is a safe dedupe key. Telegram picks the next id at random after a week with no updates. Keying on `update_id` plus `message_id` would close it. S5 left this open.
- That an approval message hit by a Telegram 429 reaches the owner. The gate records the send as `failed` and does not retry it, so the web card is the only notice. S10 should retry it.
- One-click deploy with a container (S10).
- That the outbound Worker can mask a streamed response body without buffering it whole. A value can span two chunks (S9).
