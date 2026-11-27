# Implementation plan

[SPEC.md](../SPEC.md) has the requirements. `refs/NOTES.md` (gitignored) has source-verified reference notes. This file covers only the work left. The git history holds the design and evidence of finished steps.

## Delivery

Each step lands as small commits on `main` and ends in this order:

1. `bun run check` passes. It needs Docker, because the test pool builds the sandbox image.
2. Push to `main`. `.github/workflows/ci.yml` runs the checks, applies D1 migrations, deploys, and fails unless production `/health` returns 200.
3. The step's **Prod** check passes. Without its own Prod line, the Prod check is the **Live** check (on `wrangler dev`) repeated in production.
4. The last commit message is the handoff: what changed, how production proved it, what comes next.

A failed Prod check stops all other work. Roll back with `wrangler rollback` only when the step changed no stored data. Otherwise fix forward. A step sets its new secrets with `wrangler secret put` before it deploys.

## Built

The git history holds each step's design and production evidence.

| Step | What it built | Review |
| --- | --- | --- |
| S0 to S4 | Scaffold and spikes, Pi in the `UserAgent` Durable Object with web chat, sign-in by email code, Telegram, memory slots and the Memory page, reminders and routines. | Done |
| S5 | Approval gate, web and Telegram approval cards, audit rows. | The owner's review is open. |
| S6 | Encrypted vault, setup form in web chat, link from Telegram, masking. | The owner's review is open. |
| S7 | Exa search and fetch, Gmail, Calendar, and Contacts, with approval cards for email and calendar events. | Done |
| S8a, S8e | Browser worker behind `run_browser`, a browser card in chat with live view, **Take over**, and **Stop**, and the worker's `request_approval`. | Reviewed 2026-11-27 |
| S8b | Ref tools (`browser_snapshot`, `browser_act`, and others) and `computer_action`. | Done |
| S8c | `fill_from_vault`, run one call at a time, and masked screenshots. | Done |
| S8d | `capture_browser_image` to R2, `/artifacts/:id`, inline images in web chat, Telegram photos. | Reviewed 2026-11-27. The owner ran browser tasks from Telegram. |
| S8f | Web chat pages back to the first message through `GET /api/chat/entries` and resumes with `?from=`. Answers render a Markdown subset (`shared/markdown.ts`) in web chat and as Telegram HTML. | Done. The Telegram look and a real iPhone are unproven. |

S9 sandbox is next, then S10 activity page, README, and deploy button.

S9 adds its own entries to `src/agent/modes.ts`, `src/agent/approvals/policy.ts`, `src/agent/db.ts`, and `scripts/guard.ts`.

## Decisions for the steps left

Numbers match earlier commits. The git history holds the decisions already built.

| # | Decision | Why | Rejected |
| --- | --- | --- | --- |
| D9 | Vault values never enter the sandbox. Sandbox code sends the handle in a request header. The outbound Worker swaps in the value only for an origin on the allowlist, and runs `mask()` over the headers and body of that response. | A host that echoes headers would otherwise put the value in stdout, `/workspace`, and the R2 backup. | Secrets as sandbox environment variables. |
| D10 | A new sandbox host is approved through the gated tool `sandbox_allow_host`. Egress to an unknown host fails fast with 403. | One approval mechanism. | Holding the request open until the owner answers. |
| D11 | Sandbox files persist by `DirectoryBackup` of `/workspace` to R2. | Container snapshots expire after 30 days and never pick up a new image. | Snapshots as the only durable layer. |
| D12 | A handle becomes a value in two sinks only: browser `fill_from_vault` (built) and the sandbox header swap. `openSecret(name, sink)` in `src/agent/vault/` is the only decrypt-for-use function. `scripts/guard.ts` allows only those two callers plus the localhost dev tool. | A handle substituted into any argument would let an injected `send_email` carry a secret out. | Substituting `{{vault:name}}` in every tool argument. |
| D13 | The allowlist is the approval. `fill_from_vault` is `"audit"` in `POLICY`. The sandbox header swap is no tool call, so the outbound Worker writes its own `audit` row. | The approval hash covers `{tool, args}`, and the session id changes each task, so every login would need a tap and routines would stall. | Approving each use. Remembered approvals per secret and origin. |
| D14 | One allowlist per secret: a sorted list of exact `https` origins, no wildcards. The browser compares the origin of the frame that receives the value. The sandbox compares the request origin. | One rule for both sinks. A cross-origin iframe on an allowlisted page must not get the value. | Host suffix matching. Separate lists per sink. |

New Durable Object tables left: `sandbox_sessions`, `sandbox_hosts`. Each is a new entry in `MIGRATIONS`.

**Risky tools.** A new risky tool needs only a `POLICY` entry in `src/agent/approvals/policy.ts`. `"approve"` gates it on the owner, and `"audit"` only records it. `approvalGate` in `src/agent/approvals/gate.ts` keys the approval and the `Decision` signal on the SHA-256 of canonical `{tool, args}`, sets a 30-minute deadline, notifies the web card and Telegram, and blocks a denied or expired call. Its `beforeTool` inserts the `audit` row as `started`, and its `afterTool` settles it as `blocked`, `outcome_unknown`, `failed`, or `succeeded`. No tool body writes audit rows. A decision reaches `UserAgent.receive` as `{ kind: "decision" }` and goes through `signalAs`, the only `harness.signal()` caller the guard allows.

## Facts the steps left rely on

**Storage**
- App tables live in the Durable Object's SQLite beside Pi's `pi_` tables. Write them through `openDb` in `src/agent/db.ts`, which shares Pi's queue. A direct `ctx.storage.sql` write can land inside an open Pi transaction.
- `MIGRATIONS` in `src/agent/db.ts` is an ordered list of SQL strings tracked by the `app_schema` row. Production is at version 5.

**Conversations and tools**
- `MODES` in `src/agent/modes.ts` maps each conversation mode to its tools and prompt sections. A tool reaches the model only through `MODES`. An unregistered name in `MODES` throws on open.
- Pi reruns an interrupted tool only when it is `replay: "safe"`. The rerun gets its first `api.memo` values back.
- `src/agent/reply.ts` runs one durable task per submission and sends the final text to Telegram. Each chunk writes an `audit` row first, so a crash mid-send ends as `outcome_unknown`.
- Telegram update ids are deduped through the `app.admitted` doc, which keeps the last 2,000.
- An input to a busy conversation queues in `pi.inbox` and runs after the current run answers. Never submit an owner message with `whenBusy: "steer"` or `"reject"`. A run parked in `beforeTool` is busy, so a message waits behind a pending approval or a browser task.
- An approval makes only its own conversation busy.
- The chat socket carries whole-list frames, `approvals` and `setups`, pushed by `UserAgent.#broadcast` when the rows change. The log renders them below the messages.
- The web app has no React effect hooks (SPEC). `web/src/store.ts` has `store`, `query`, and `clock`. `web/src/chat-store.ts` owns the chat socket. `scripts/guard.ts` refuses the hooks.
- The chat socket also carries a `browser` frame of `BrowserCard`s. `web/src/viewer.ts` is the viewer state machine, and `web/src/live-view.ts` holds its store and DOM actions.
- `dev_risky_echo` and `dev_vault_echo` exist only when `BETTER_AUTH_URL` is on `localhost`.

**Tests**
- Tests run `test/worker.ts`, which overrides `UserAgent.modelAccess()` with Pi's faux provider and `UserAgent.now()` with `travel(ms)`. The faux script is shared by every conversation in the Durable Object. `modelRequests(userId)` returns every request.
- Every test signs in as the one owner. A pending approval left by one test keeps the conversation busy for the next unless the test deletes the user.
- `modelView()` folds Pi's `pi.system` change messages into what the model saw.
- `fakeKernel()` in `test/helpers.ts` fakes Kernel at `fetch`.

**Operations**
- Telegram cannot reach `wrangler dev` from the development machine. Telegram checks run in production. Local sign-in reads the code from the `wrangler dev` log.
- A var and a secret cannot share a name. To turn a var into a secret, deploy without the var first.
- The CI token needs **D1: Edit**. Without it, migrations fail with error 7403.
- After a Better Auth upgrade, run `scripts/auth-migration.ts`.
- `wrangler tail` drops `tool-timing` lines from Durable Object work outside a request. Read Perf numbers from Workers Logs, in the Worker's Observability tab.

**Kernel**
- `src/integrations/kernel.ts` is the only Kernel client. Fixed scripts live in `src/integrations/kernel-scripts.ts` and run through `deps.browsers.script`.
- A failed script returns HTTP 200 with `success: false`, `error`, and `stderr`.
- `wrangler dev` on the development machine cannot reach Kernel's browser hosts, so browser checks run in production.

## Steps

Unit tests run on workerd with Pi's faux model and assert what an owner could observe.

### What S9 uses from S6

- `openSecret(name, { kind: "browser" | "sandbox", origin })` in `src/agent/vault/vault.ts` returns the payload, or refuses an origin off the allowlist. The guard allows it only in `src/agent/vault/`, `src/agent/tools/dev.ts`, and `src/agent/tools/browser-worker.ts`. S9 adds one caller.
- `maskExtension` in `src/agent/vault/hooks.ts` masks the output of every registered tool. The sandbox outbound Worker runs outside the Durable Object and builds its own mask with `compileMask`.
- Handles are `{{vault:name}}`, with names matching `NAME_PATTERN` in `src/agent/vault/parse.ts`. `canonicalOrigin` there is the D14 origin rule.

### S9. Sandbox

- [ ] Files: `src/sandbox/`, `src/agent/tools/sandbox.ts`, `wrangler.jsonc`, `package.json` (`@cloudflare/sandbox@1.0.3`).
- [ ] Change: one sandbox per owner, with exec, read, write, and expose port. Backup and restore (D11). Egress (D9, D10). No model key in the image, environment, or outbound path.
- [ ] Unit: try the real container in the test pool first, else fake it behind `exec`. A blocked host returns 403. `sandbox_allow_host` pauses for approval. A header handle is swapped only for an allowlisted origin. An echoed swapped header reaches the sandbox as the handle. The container environment holds no secret.
- [ ] Live, in `wrangler dev` with Docker: write a file, stop and start the sandbox, read it back. Run `env` and `curl` to an unlisted host. Pass: no key, and a 403.
- [ ] Perf: cold start and restore of a 100 MB workspace against the baseline.

### S10. Activity page, README, deploy button

- [ ] Files: `web/` (activity), `README.md`, `package.json` (`cloudflare.bindings` descriptions).
- [ ] Change: one page lists audit rows, pending approvals, routines, browser tasks, and sandbox sessions. The README covers every secret, the token scopes, and the limits.
- [ ] Unit: the activity endpoint returns each list and never a secret value.
- [ ] Live: the full Done-means walk in `wrangler dev`, then in production.
- [ ] Perf: the page loads in under 500 ms with 10,000 audit rows.
- [ ] Risk: the deploy button cannot build the container image. Plan a one-click core deploy plus `bun run deploy:sandbox`.

## Open decisions for the owner

1. **The allowlist as the approval (D13).** The other choice is a tap for every login, which stops unattended routines. Reversible in the S6 review.
2. **What `send_message` can reach.** A bot can message only a user who started it, so on Telegram the only recipient is the owner. Recommendation: accept it and keep the risk rule in `policy.ts` for later channels.
3. **Gmail label changes and calendar edits.** Both need the `gmail.modify` scope or more and a relink. Recommendation: decide after a week of use.
4. **Messages during a browser task.** A message waits until the worker settles, and **Stop** on the card ends a task. The other choice returns from `run_browser` at once and delivers the result as a new input, which needs a second path for routines. Recommendation: keep the parked call and measure task lengths.
5. **The worker's model.** `BROWSER_MODEL` defaults to `MODEL`. Recommendation: try a smaller model.

## Unproven

- That an unverified OAuth app keeps its refresh token past 7 days with restricted Gmail scopes. Production is in Testing status, so the owner relinks every 7 days.
- That Exa's `/contents` cannot carry text out. The `audit` row records it and nothing blocks it.
- That the worker calls `request_approval` before every consequential action. Nothing in code checks it. The owner accepted this risk on 2026-11-27, and the fallback is a code-level submit guard.
- That an open live view survives its URL's 10-minute lifetime.
- That a ref still names the same element after the page changes between two calls. Each ref tool takes a new snapshot first, and a changed page renumbers refs.
- That a full-viewport screenshot stays under the model provider's image limit. Screenshots are not resized.
- That a takeover on a phone accepts touch input. The pane's phone emulation sends mouse events, and Kernel's view ignored them.
- What happens when the owner takes over while the worker still acts. A takeover is normally on a waiting task.
- That the mask stops a value that model-written code reads and re-encodes.
- That a Telegram reply delivers 2 to 4 browser images as one media group. Unit tests cover the upload. Production has sent one photo only.
- That a filled login reaches the secure area and the saved profile opens it in a new task. The owner tested S8c with a fake account, so the site refused the login.
- That Kernel's audit log does not keep the `code` body of a `playwright.execute` request.
- That `update_id` alone is a safe dedupe key. Telegram picks a random next id after a week with no updates.
- That an approval message hit by a Telegram 429 reaches the owner. The gate records `failed` and does not retry. S10 should retry it.
- One-click deploy with a container (S10).
- That the outbound Worker can mask a streamed body without buffering it. A value can span two chunks (S9).
- That Telegram answers malformed HTML with a 400. The Bot API page names no error for it (S8f).
- That the log holds still on a real iPhone. The scroll measurements ran on the iOS 18.1 simulator. iOS can still drop a `scrollTop` write if a new message lands during a fling (S8f).
