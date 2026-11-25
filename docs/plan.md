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
S0 to S5                                   done (S5 awaits the owner's review)
 └─ S5 approvals + audit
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
| D6 | One `audit` table is both the audit log and the side-effect intent log. A row is inserted as `started` before the call. A `started` row found again for the same memo key means a crash mid-call, and it becomes `outcome_unknown`. | The audit row and the intent row are the same fact. | Two tables that must stay in sync. |
| D8 | The model gets structured browser actions (navigate, snapshot, click, type, submit, fill_from_vault, screenshot), run through Kernel's HTTPS `playwright.execute`. | Arbitrary code cannot be classified as risky. An open CDP socket pins the DO and keeps the browser billing. | `@onkernel/browser-loop`. It needs Node and `sharp`. |
| D9 | Vault values never enter the sandbox. Sandbox code sends the handle in a request header, and the outbound Worker swaps in the value only for an origin on that secret's allowlist. It runs `mask()` over the headers and body of the response to a swapped request. | A vault secret must never appear in the sandbox. A host that echoes request headers would otherwise put the value in stdout, `/workspace`, and the R2 backup. | Secrets as sandbox environment variables. |
| D10 | A new sandbox host is approved through a gated tool, `sandbox_allow_host`. Egress to an unknown host fails fast with 403. | One approval mechanism. | Holding the outbound request open until the owner answers. |
| D11 | Sandbox files persist by `DirectoryBackup` of `/workspace` to R2. | Container snapshots expire after 30 days and never pick up a new image. | Snapshots as the only durable layer. |
| D12 | A handle becomes a value in two sinks only: browser `fill_from_vault` and the sandbox outbound header swap. `openSecret(name, sink)` in `src/agent/vault/` is the only function that decrypts for use, and `scripts/guard.ts` allows only those two callers plus the localhost dev tool. | OpenInstinct never puts a value in a tool argument or result (`refs/NOTES.md`, surprise 3). A handle substituted into any argument would let an injected `send_email` carry a secret out. | Substituting `{{vault:name}}` in every tool argument. |
| D13 | The allowlist is the approval. `fill_from_vault` is `"audit"` in `POLICY`, not `"approve"`. The sandbox header swap is no tool call, so the outbound Worker writes its own `audit` row, as the Telegram send does. | The approval hash covers `{tool, args}`, and a browser session id changes each task, so every login would need a tap and routines would stall. The value can only reach an origin the owner chose. | Approving each use. Remembered approvals per secret and origin, a second mechanism. |
| D14 | One allowlist per secret, a sorted list of exact origins (`https://host[:port]`, no wildcards, `https` only). The browser compares the origin of the frame that receives the value. The sandbox compares the request origin. | One rule for both sinks. An iframe from another origin on an allowlisted page must not receive the value. | Host suffix matching. Separate browser and sandbox lists. |
| D15 | One `vault_items` row per secret: `id`, `name` (unique slug, the handle), `kind` (`login`, `card`, `note`), `label`, `hint`, `origins` (canonical JSON), `ciphertext`, `created_at`. No update. The ciphertext is `v1.<iv>.<ciphertext and tag>` in base64url, AES-256-GCM through WebCrypto, with associated data `vault\0id\0name\0kind\0origins`. | Binding `name` and `origins` into the associated data makes a row with a widened allowlist or a swapped name fail to decrypt. The `v1` prefix leaves room for key rotation. | OpenInstinct's two tables, which one Durable Object does not need. Origins inside the payload, which the UI could not list without decrypting. |
| D16 | `mask()` replaces each value with its handle at every edge of the Durable Object: inbound messages, `afterTool`, live tool output, outbound channel text, approval cards, audit rows, and logs. It matches the literal value and its JSON-escaped, URL-encoded, hex, and base64 forms, in one compiled pattern, longest first. The Durable Object builds the pattern on wake and after each add or delete. Only fields of 8 or more characters are matched. | The two sinks keep values out by design. `mask()` covers what comes back: a page that prints a password, a host that echoes a header, an owner who pastes a secret in chat. A 3-digit card code would match unrelated text. | Masking alone, with no sink rule. Masking short fields. |

New DO tables: `vault_items` (D15), `browser_sessions`, `sandbox_sessions`, `sandbox_hosts`. Each one is a new entry in `MIGRATIONS`.

**Risky tool flow.** A new risky tool needs only a `POLICY` entry in `src/agent/approvals/policy.ts`: `"approve"` gates it on the owner, and `"audit"` only records it. `approvalGate` in `src/agent/approvals/gate.ts` does the rest. It keys the approval and the `Decision` signal on the SHA-256 of canonical `{tool, args}`, memoizes a 30-minute deadline, notifies the owner on the web card and in Telegram, and blocks a denied or expired call. It is installed last in `buildRegistry`, so no later hook can rewrite arguments. A decision reaches `UserAgent.receive` as `{ kind: "decision" }` and goes through `signalAs`, the only caller of `harness.signal()` that `scripts/guard.ts` allows.

**Side effect flow.** For a tool that `policy.ts` lists, the gate's `beforeTool` inserts the `audit` row as `started` (insert-if-absent, keyed on the tool task), and its `afterTool` settles it: `blocked`, `outcome_unknown` for a result Pi marks `interrupted`, `failed` for an error, and `succeeded` otherwise. No tool body writes audit rows, so a new risky tool cannot skip them. A Telegram reply send inserts its own row before the call and settles it after, and a send found in flight after a crash becomes `outcome_unknown`. Nothing is retried. Effect tools keep Pi's default `replay: "unsafe"`.

## Facts the steps left rely on

**Storage**
- App tables live in the DO's SQLite beside Pi's `pi_` tables. Write them through chord's `DurableObjectSqliteDatabase` (`openDb` in `src/agent/db.ts`), which shares Pi's queue. A direct `ctx.storage.sql` write can land inside one of Pi's open transactions.
- `MIGRATIONS` in `src/agent/db.ts` is an ordered list of SQL strings, tracked by the `app_schema` row. Each runs once in a transaction. A step that changes an app table appends one entry. Production is at version 3, which added `approvals` and `audit`.

**Conversations and tools**
- `MODES` in `src/agent/modes.ts` maps each conversation mode to its tools and prompt sections. `UserAgent.#applyMode` writes the tool list into Pi's `AgentState.tools`. A new tool reaches the model only once it is in `MODES`. A name in `MODES` that is not registered throws on open.
- Pi reruns an interrupted tool only when it is `replay: "safe"`, and the rerun gets its first `api.memo` values back. The memory tools are safe because their writes are idempotent.
- `src/agent/reply.ts` is one durable task per submission whose final text goes to Telegram, both inbound messages and routine runs. Each chunk writes an `audit` row before the send and commits an `inFlight` flag, so a crash mid-send ends as `outcome_unknown` with no retry.
- An inbound id is the Pi `requestId`. Telegram update ids are also deduped in the DO through the `app.admitted` doc, which keeps the last 2,000. A decision needs no dedupe, because a second tap on a decided approval changes nothing.
- The web socket carries an `approvals` server frame with every open approval and a `decide` client frame. S10's activity page can read the same rows.
- `dev_risky_echo` is registered only when `BETTER_AUTH_URL` is on `localhost`. The test worker turns it on.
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

### S6. Vault (review-gated)

S6 ships the store, the masking, and the tools that carry no value. The two sinks land with their consumers in S8 and S9.

- [ ] Depends on: `VAULT_MASTER_KEY`, 32 random bytes in base64.
- [ ] Files: `src/agent/vault/` (`crypto.ts`, `store.ts`, `mask.ts`), `src/agent/tools/vault.ts`, `src/agent/db.ts` (migration 4), `web/` (vault page), hook wiring in `harness.ts`, `scripts/guard.ts`.
- [ ] Data shape (D15): `VaultItem = { id, name, kind, label, hint, origins }` is everything outside `src/agent/vault/` can hold. Payloads are `login { username, password }`, `card { number, name, expMonth, expYear, code, postalCode }`, and `note { value }`. `Sink = { kind: "browser" | "sandbox" | "dev", origin }`.
- [ ] Change, store: `addItem`, `deleteItem`, `listItems`, and `openSecret(name, sink)`, which refuses an origin off the allowlist. The list query names its columns and never selects `ciphertext`. A password or a note shorter than 8 characters is rejected.
- [ ] Change, mask (D16): `mask()` runs before any truncation at each edge D16 lists.
- [ ] Change, tools: `vault_list` returns handles with kind, label, hint, and origins. `request_vault_setup` returns a link to the vault page with kind, name, and origin prefilled, and takes no secret. `dev_vault_echo`, registered only on `localhost`, opens a secret through the `dev` sink and returns it in each encoding.
- [ ] Change, web: add and delete, with one form per kind and an origins field. No read endpoint. The mutation routes return `VaultItem`, never a payload.
- [ ] Change, guard: only `fill_from_vault`, the sandbox outbound Worker, and `dev_vault_echo` may call `openSecret`. Nothing outside `src/agent/vault/` may import `crypto.ts`.
- [ ] Unit: after `dev_vault_echo` returns a secret in each encoding, the value appears nowhere in model input, history, tool output, or the Telegram reply. An inbound message that contains a stored value reaches the model as the handle. A handle passed to `send_message` arrives as plain text. No route returns a stored value. `openSecret` refuses an origin off the allowlist and a secret with no origins. Decrypt fails when `origins` or `name` changes in the row.
- [ ] Live: add a secret in the UI, ask "what is my github password", and confirm the reply and the stored history hold only the handle. Paste the password into chat and confirm the stored history holds the handle.
- [ ] Perf: `mask()` on 1 MB of tool output with 50 secrets under 50 ms.
- [ ] README limit: `mask()` is a guard, not a proof. It misses a value split across two outputs, a value inside a larger base64 string, and card codes and expiry dates.

### S7. Google tools

- [ ] Depends on: S5, a Google OAuth client, `EXA_API_KEY`.
- [ ] Files: `src/integrations/{google,exa}.ts`, `src/agent/tools/{web,gmail,calendar,contacts}.ts`, `web/` (settings).
- [ ] Change: link Google through Better Auth with offline access. Exa search and fetch. Gmail read, draft, and send. Calendar read and write. Contacts read. Sends and writes are risky and use deterministic ids, so a retry cannot duplicate.
- [ ] Unit: with Google faked at `fetch`, send and calendar write pause for approval and read does not. An expired token refreshes once. A 401 asks the owner to relink.
- [ ] Live: link the account, approve one email to yourself, and find it in the inbox.
- [ ] Risk: in Google's Testing status, refresh tokens likely expire after 7 days. The README must say so.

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

1. **The allowlist as the approval (D13).** SPEC no longer asks before each use of a vault secret. The other choice is a tap for every login, which stops unattended routines. S6 is review-gated, so the owner can reverse this before S8 builds on it.
2. **What `send_message` can reach.** A bot can message only a user who started it, so on Telegram the only recipient is the owner. Messaging anyone else means Gmail until another channel exists. The recommendation is to accept that and keep the risk rule in `policy.ts` for later channels.

## Unproven

- A CDP WebSocket on port 8443 from a deployed DO. Local workerd does not apply Cloudflare's outbound port rules (S8).
- That `update_id` alone is a safe dedupe key. Telegram picks the next id at random after a week with no updates. Keying on `update_id` plus `message_id` would close it. S5 left this open.
- That an approval message hit by a Telegram 429 reaches the owner. The gate records the send as `failed` and does not retry it, so the web card is the only notice. S6 or S10 should retry it.
- One-click deploy with a container (S10).
- That the outbound Worker can mask a streamed response body without buffering it whole. A value can span two chunks (S9).
