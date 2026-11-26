# Implementation plan

[SPEC.md](../SPEC.md) has the requirements. `refs/NOTES.md` (gitignored) has source-verified reference notes. This file covers only the work left. The git history holds the design and evidence of finished steps.

## Delivery

Each step lands as small commits on `main` and ends in this order:

1. `bun run check` passes. It needs Docker, because the test pool builds the sandbox image.
2. Push to `main`. `.github/workflows/ci.yml` runs the checks, applies D1 migrations, deploys, and fails unless production `/health` returns 200.
3. The step's **Prod** check passes. Without its own Prod line, the Prod check is the **Live** check (on `wrangler dev`) repeated in production.
4. The last commit message is the handoff: what changed, how production proved it, what comes next.

A failed Prod check stops all other work. Roll back with `wrangler rollback` only when the step changed no stored data. Otherwise fix forward. A step sets its new secrets with `wrangler secret put` before it deploys.

```
S0 to S7                  done (S5 and S6 await the owner's review)
S8 browser
  S8a worker, run_browser   done, review-gated
  S8e no effects, then the browser card in chat   next, reviewed with S8a
  S8b ref tools ─ S8c vault autofill
  S8d images (review-gated), needs only S8a
S9 sandbox                 parallel to S8
S10 activity page, README, deploy button   after S8 and S9
```

S8 and S9 share `src/agent/modes.ts`, `src/agent/approvals/policy.ts`, `src/agent/db.ts`, and `scripts/guard.ts`. Each adds only its own entries there.

## Decisions for the steps left

Numbers match earlier commits. Rows for built decisions are gone.

| # | Decision | Why | Rejected |
| --- | --- | --- | --- |
| D8 | The worker uses `playwright_execute` with model-written code first, the ref tools second, and `computer_action` last, all over Kernel's HTTPS API. | Model-written code finishes a page in one call where fixed actions take several. | Fixed actions with a submit classifier in code. `@onkernel/browser-loop`, which needs Node and `sharp`. |
| D9 | Vault values never enter the sandbox. Sandbox code sends the handle in a request header. The outbound Worker swaps in the value only for an origin on the allowlist, and runs `mask()` over the headers and body of that response. | A host that echoes headers would otherwise put the value in stdout, `/workspace`, and the R2 backup. | Secrets as sandbox environment variables. |
| D10 | A new sandbox host is approved through the gated tool `sandbox_allow_host`. Egress to an unknown host fails fast with 403. | One approval mechanism. | Holding the request open until the owner answers. |
| D11 | Sandbox files persist by `DirectoryBackup` of `/workspace` to R2. | Container snapshots expire after 30 days and never pick up a new image. | Snapshots as the only durable layer. |
| D12 | A handle becomes a value in two sinks only: browser `fill_from_vault` and the sandbox header swap. `openSecret(name, sink)` in `src/agent/vault/` is the only decrypt-for-use function. `scripts/guard.ts` allows only those two callers plus the localhost dev tool. | A handle substituted into any argument would let an injected `send_email` carry a secret out. | Substituting `{{vault:name}}` in every tool argument. |
| D13 | The allowlist is the approval. `fill_from_vault` is `"audit"` in `POLICY`. The sandbox header swap is no tool call, so the outbound Worker writes its own `audit` row. | The approval hash covers `{tool, args}`, and the session id changes each task, so every login would need a tap and routines would stall. | Approving each use. Remembered approvals per secret and origin. |
| D14 | One allowlist per secret: a sorted list of exact `https` origins, no wildcards. The browser compares the origin of the frame that receives the value. The sandbox compares the request origin. | One rule for both sinks. A cross-origin iframe on an allowlisted page must not get the value. | Host suffix matching. Separate lists per sink. |
| D27 | `fill_from_vault` runs inside `playwright.execute` scripts: classify the form, check the frame origin, tag the inputs, write from the frame. Browsers have no telemetry. | The origin check and the write happen in one frame. Kernel stores script text only with telemetry on. | A CDP socket from the server, which pins the Durable Object. Kernel's vault `fill` API, which keeps a second copy and has no destination allowlist. |
| D28 | The worker calls `request_approval` before a purchase, a message to another person, a destructive change, or another consequential action. It is `"approve"` in `POLICY`, so the gate, cards, expiry, and audit apply. | Model-written code cannot be classified in code, so the prompt carries the rule. | A submit classifier with a server-read preview. Passing authorization as text through the coordinator, with no tap and no audit row. |
| D29 | Routine steps need no tap: a search, a vault login, a form that changes nothing outside the task. | D13 already lets a routine log in unattended. | A tap for every form submit. |
| D30 | The model never sees a Kernel live view URL. Web chat mints a `control` URL with a 10-minute lifetime when a card opens its view, after it checks the owner's session. | A live view URL cannot be revoked, so it is a credential. | Returning the URL to the coordinator. |
| D31 | The live browser lives in a card in web chat. A card exists while its task runs or holds an open browser. The view uses one `control` URL and switches watch and control with `KERNEL_SET_READ_ONLY`. The Browser tab goes away. | The owner never leaves the conversation. A task that waits for a takeover has finished as `failure` with its browser open, and the old tab listed only running tasks, so takeover was unreachable. | A Browser tab with the iframe. Opening the URL in a new browser tab, which pop-up blockers stop. Separate `read` and `control` URLs. |
| D32 | The web app has no React effect hooks. Server data comes from stores read with `useSyncExternalStore`: a store's `subscribe` opens its fetch, socket, or timer, and its unsubscribe closes them. A value derived from props or state is computed during render. A DOM listener lives in a ref callback that returns its cleanup. A user action runs in its event handler. `scripts/guard.ts` refuses `useEffect`, `useLayoutEffect`, and `useInsertionEffect`. | An effect hides when work runs and what it waits on. A store has one owner for each connection and timer, and its state machine is plain TypeScript a test can call. `requestFullscreen()` and `iframe.focus()` need the click's user activation, which an effect has already lost. | Keeping effects for subscriptions only, a rule nobody can check. A data library such as TanStack Query, a new dependency for five fetches. |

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
- The web app had 10 `useEffect` calls at `7b174cb`: 4 in `app.tsx`, 2 in `memory.tsx`, 2 in `vault.tsx`, 1 in `settings.tsx`, 1 in `browser.tsx`. S8e removes them all (D32).
- Cloudflare defers code updates for an active Durable Object by default. After the S8e deploy, the Worker ran the new code while `UserAgent` still ran S8a for over 9 minutes, so the chat socket sent no `browser` frame. That also explains the 500 on the first `GET /api/browser` after S8a. `wrangler.jsonc` sets `code_update_strategy` to `immediate`. The objects survive a reset at any point.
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
- A failed script returns HTTP 200 with `success: false`, `error`, and `stderr`.
- Refs from `page.ariaSnapshot({ mode: "ai" })` look like `f1e7` and resolve with `page.locator("aria-ref=f1e7")`. A ref to a replaced node waits its full timeout and fails. A tool that takes a ref uses a short timeout and turns the failure into "snapshot again".
- The worker's model must come from the coordinator's provider. An unknown model id settles the worker `unanswered`.
- **Stop** cancels every pending approval in the worker's conversation, aborts the worker, and deletes its browsers.
- The live view loads in an iframe on our origin with `allow="autoplay; clipboard-read; clipboard-write"`. Our Worker sends no CSP. In production, `KERNEL_CONNECTED` arrived at 3,824 ms with capabilities `["setReadOnly"]` and `KERNEL_PLAYING` at 5,686 ms (one sample). `KERNEL_SET_READ_ONLY` was acknowledged with `KERNEL_READ_ONLY_CHANGED`. Messages come from `https://prod-iad-<host>.kernel.sh:8443`. Kernel finds the parent origin from `document.referrer`, so never send `Referrer-Policy: no-referrer`.
- `playwright_execute` baseline, a script that returns `1`, production: 1,821 ms cold, 248 to 269 ms warm. "The S8a baseline's maximum" means 1,821 ms cold and 269 ms warm.
- Production timings: create 409 ms, `goto` and title 2,111 ms, `ariaSnapshot` 371 to 401 ms, delete 260 ms.
- Sandbox under `wrangler dev`: cold start and first exec 483 to 499 ms, warm exec 55 to 62 ms.

## Steps

Unit tests run on workerd with Pi's faux model and assert what an owner could observe.

### S5 to S7 (done)

S5 approvals and S6 vault await the owner's review. What S8 and S9 build on from S6:

- `openSecret(name, { kind: "browser" | "sandbox", origin })` in `src/agent/vault/vault.ts` returns the payload, or refuses an origin off the allowlist. The guard allows it only in `src/agent/vault/` and `src/agent/tools/dev.ts`. S8c and S9 each add one caller.
- `maskExtension` in `src/agent/vault/hooks.ts` masks the output of every registered tool. The sandbox outbound Worker runs outside the Durable Object and builds its own mask with `compileMask`.
- Handles are `{{vault:name}}`, with names matching `NAME_PATTERN` in `src/agent/vault/parse.ts`. `canonicalOrigin` there is the D14 origin rule.

### S8. Browser

```
owner ─ chat or routine conversation (coordinator)
          └─ run_browser({ message, taskId? })         parks until the worker settles
               └─ worker conversation, mode "browser"  one per taskId
                    ├─ manage_browsers, playwright_execute, browser_*, computer_action
                    ├─ vault_list, fill_from_vault
                    ├─ capture_browser_image ─> R2 ─> /artifacts/:id
                    ├─ request_approval ─> approval gate ─> owner
                    └─ complete_browser_task({ status, message, images })
web chat ─ browser card ─ live view iframe (watch, take over, full screen, stop)
```

Built in S8a: `run_browser`, `manage_browsers`, `playwright_execute`, `request_approval`, `complete_browser_task`. The worker tools left:

| Tool | Arguments | Backend | Risk |
| --- | --- | --- | --- |
| `browser_snapshot` | `session_id`, `ref?` | accessibility tree with refs | none |
| `browser_text` | `session_id`, `ref?` | page text | none |
| `browser_find` | `session_id`, a text or role query | matching refs | none |
| `browser_wait_for` | `session_id`, a text, URL, title, value, or element condition | waits, then reports | none |
| `browser_act` | `session_id`, 1 to 8 ref steps | runs them within 8 s, returns the next state cut to 4,000 characters | none |
| `computer_action` | `session_id`, 1 to 20 actions: `click_mouse`, `move_mouse`, `type_text`, `press_key`, `scroll`, `drag_mouse`, `set_cursor`, `sleep` up to 2,000 ms, `write_clipboard`, `read_clipboard`, `screenshot`, `get_mouse_position` | Kernel computer controls | none |
| `capture_browser_image` | `session_id`, `label`, `source` (`viewport`, `full_page`, `element`, `image_resource`) | a private image in R2 | none |
| `vault_list` | none | built in S6 | none |
| `fill_from_vault` | `browserSessionId`, `handle` | fills the form of the focused control. Returns `filledClaims`, `kind`, `origin`, `success`. | audit |

Rules for the tools left:

- Every tool that takes a session id first checks that `browser_sessions` holds it for this worker's task.
- Every text result goes through `untrusted(origin, text)`. `maskExtension` replaces vault values with handles.
- The `browser_*` tools are fixed scripts sent through `playwright.execute`. S8b copies their argument schemas from the `@onkernel/browser-loop@0.12.0` tool declarations.
- `fill_from_vault` reads the frame origin of the focused control and calls `openSecret(name, { kind: "browser", origin })`. A login needs a writable browser. The fill tags every input in the form with `data-vault-secret`. Every screenshot runs between two scripts that add and remove a style hiding `[data-vault-secret]` and password inputs. The remove runs after a failure too.

#### S8a. Worker, `run_browser`, Kernel session (done, review-gated)

Proved in production on 2026-11-27. `src/integrations/kernel.ts` is the only Kernel client. `src/agent/browser/` holds the task and session rows and both prompts. `src/agent/tools/run-browser.ts` is the coordinator's tool. `src/agent/tools/browser-worker.ts` holds the worker tools, and S8b and S8c add theirs to `browserWorkerTools` and `MODES.browser`.

- [ ] Review: the owner checks the S8e browser card, a takeover, and the `request_approval` card in production before S8b starts.

#### S8e. No effects, then the browser card in chat

Two units, committed in this order. Unit 1 lands the ban with every caller migrated (D32). Unit 2 builds the card on it (D31).

- [ ] Depends on: S8a. Lands before S8b.
- [ ] First test: a ref callback's returned cleanup runs on unmount and when the element changes, in React 19.2.9. The iframe listener rests on it.

**Unit 1. Stores and the ban.**

- [ ] Files: `web/src/store.ts` (new), `web/src/chat-store.ts` (new), `web/src/app.tsx`, `web/src/memory.tsx`, `web/src/settings.tsx`, `web/src/vault.tsx`, `scripts/guard.ts`.
- [ ] Shapes:

```ts
type Store<T> = { get(): T; subscribe(listener: () => void): () => void };
const useStore = <T,>(store: Store<T>) => useSyncExternalStore(store.subscribe, store.get);

// fetches on first subscribe, then every pollMs while subscribed
type Query<T> = Store<T | undefined> & { refresh(): Promise<void> };
function query<T>(url: string, parse: (body: unknown) => T, pollMs?: number): Query<T>;

// one tick per second while subscribed
const clock: Store<number>;
```

- [ ] Change, one replacement per current effect:

| Effect today | Replacement |
| --- | --- |
| `App` loads `/api/me` | `query("/api/me")`, `refresh()` after sign-in |
| `Chat` opens the socket and reconnects | `chatStore` connects on first subscribe, reconnects with the same backoff, and holds `status`, `view`, `approvals`, `setups`, and `outbox`. `send` and `decide` are store methods. |
| `Chat` prunes the outbox when a message is placed | `chatStore` prunes on each `view` or `ops` frame |
| `TelegramLink` polls while a code is shown | a query with `pollMs: 3000`, rendered only while a code is shown. The expiry is read from `clock`. |
| `PersonalInfo` resets its draft when `info` changes | render `dirty ? draft : fromInfo(info)` |
| `MemoryPage` loads and polls every 5 s | `query("/api/memory", parse, 5000)` |
| `SettingsPage` loads `/api/google` | `query("/api/google")` |
| `VaultPage` loads items and the setup | two queries. The setup query exists only when `?setup=` is set. |

- [ ] Change, guard: a rule refuses any identifier `useEffect`, `useLayoutEffect`, or `useInsertionEffect` in every file, so `React.useEffect` fails too. Show it failing on a probe file.
- [ ] Unit: the guard probe. The existing tests pass unchanged.
- [ ] Live: sign in, chat, link Telegram, edit Personal Info, and add and delete a vault item, each as before.

**Unit 2. The browser card.**

- [ ] Files: `src/channels/web-socket.ts`, `src/agent/user-agent.ts`, `src/agent/browser/tasks.ts`, `src/agent/browser/cards.ts` (new), `src/agent/browser/instructions.ts`, `src/agent/tools/run-browser.ts`, `src/worker.ts`, `web/src/chat-store.ts`, `web/src/viewer.ts` (new), `web/src/browser-card.tsx` (new), `web/src/app.tsx`, `web/src/style.css`, `web/src/browser.tsx` (deleted), `test/browser.test.ts`, `test/chat.test.ts`.
- [ ] Shapes:

```ts
type BrowserCard = {
	id: string;
	title: string;
	domains: string[];
	startedAt: number;
	state: "working" | "waiting"; // waiting: finished, browser still open
};

// ServerFrame gains:
| { type: "browser"; cards: BrowserCard[] }

// web/src/viewer.ts: one open view per tab, a store with plain transitions
type Viewer =
	| { kind: "closed" }
	| { kind: "minting"; taskId: string; mode: Mode; full: boolean }
	| { kind: "live"; taskId: string; mode: Mode; full: boolean; url: string; playing: boolean; toggles: boolean }
	| { kind: "lost"; taskId: string; mode: Mode; full: boolean; why: string };
type Mode = "watch" | "control";
```

- [ ] Change, server:
  - `browserCards(db)` returns tasks that are `running` or hold an `open` session.
  - The DO pushes the `browser` frame on connect, and again when the frame changes. Pushes come after `run_browser` starts, finishes, or is cancelled, after every worker tool through an `afterTool` hook, and after **Stop**.
  - `stopBrowserTask` closes the browsers of a waiting task and leaves its status.
  - A mint that gets `not_found` closes the session row, so the card goes away.
  - Delete `GET /api/browser`. `/browser` serves the chat. The coordinator rule says to press **Take over** on the task's card in web chat at `${appUrl}/browser`.
- [ ] Change, web:
  - `chatStore` keeps `cards`. On each `browser` frame it calls `nextOpen(before, after)`. A card that is new, or that turned `waiting`, opens in watch mode. The initial frame opens nothing. A closed card closes its view.
  - `viewer.open(taskId, mode)` posts `/api/browser/live-view` and moves `minting` to `live` or `lost`. A second open replaces the first. `reconnect()` mints again.
  - The iframe's ref callback adds a `message` listener that accepts events only from that iframe's `contentWindow`. It feeds `viewer.receive(event)`: `KERNEL_CONNECTED` sets `toggles` from `capabilities`, `KERNEL_PLAYING` sets `playing`, and a failure, timeout, or pause moves to `lost`. The cleanup removes the listener.
  - **Take over** runs in its click handler. It calls `viewer.setMode("control")`, posts `KERNEL_SET_READ_ONLY` `false` (or reloads the URL without `readOnly` when `toggles` is false), and focuses the iframe. **Hand back** sets read-only again. **Done** hands back and sends "I'm done in the browser." through `chatStore.send`.
  - **Full screen** runs in its click handler. It calls `requestFullscreen()` on the view element and sets `full`, whose fixed full-page class covers a refused request. The view element's ref callback listens for `fullscreenchange` and `Escape` and clears `full`.
  - A card uses `.card` at full log width: the title, then "Working on example.com · 0:42" (from `clock`) or "Waiting for you", then a 16:10 view with 8 px radius, then `.actions`. Cards render after the messages and before approval cards. Control mode adds a 2 px border and "You have control".
  - Remove the Browser tab and `web/src/browser.tsx`.
- [ ] Unit:
  - A socket gets a `browser` frame with the running task, then one without it once the task ends with no open browser.
  - A task that finishes `failure` with its browser open stays as `waiting`. **Stop** deletes that browser and removes the card. The task keeps `failure`.
  - No socket frame and no model request holds the live view URL.
  - A mint for a browser Kernel no longer has returns 409 and removes the card.
  - `GET /api/browser` returns 404.
  - `viewer` transitions, called directly: open, mint failure, `receive` of each Kernel event, a second open replacing the first.
- [ ] Live, in production: ask for a task that waits on `request_approval`. Pass: the card opens and shows the page under 10 s, with the approval card below it. Press **Take over** and type in a page field. Pass: the text appears in the remote page. **Full screen**, then **Exit**. Pass: the view fills the window and returns. **Stop**. Pass: the card leaves, and the approval card says it was cancelled. Repeat the takeover at phone width.
- [ ] Perf: time from opening a view to `KERNEL_PLAYING`, 6 samples. Fail above 11,400 ms, twice the prototype's sample.

#### S8b. Ref tools and computer actions

- [ ] Depends on: S8e.
- [ ] Files: `src/integrations/kernel.ts`, `src/integrations/kernel-scripts.ts`, `src/agent/tools/browser-worker.ts`, `src/agent/modes.ts`, `test/browser.test.ts`.
- [ ] Change: `browser_snapshot`, `browser_text`, `browser_find`, `browser_wait_for`, `browser_act`, `computer_action`. Each script is a string constant that takes one JSON argument. `browser_act` drops `expect` and `timeout_ms` from its steps and reports `dispatched`, `uncertain`, or `not_dispatched`. A `computer_action` screenshot reaches the model as an image part.
- [ ] Unit: a stale ref returns an error that says to snapshot again. `browser_act` rejects a ninth step. `computer_action` rejects a `sleep` above 2,000 ms and a twenty-first action. A snapshot holding a vault value reaches the model with the handle, inside `<untrusted>`.
- [ ] Live, in production: a task where `playwright_execute` is forbidden. Pass: the worker finishes with `browser_snapshot` and `browser_act`, and Workers Logs shows both.
- [ ] Perf: `browser_act` with one click, 6 samples. Fail above twice the S8a warm maximum plus 1,000 ms.

#### S8c. Vault autofill and screenshot masking

- [ ] Depends on: S8b, for the `computer_action` screenshot.
- [ ] Files: `src/agent/tools/browser-worker.ts`, `src/integrations/kernel-scripts.ts`, `src/agent/approvals/policy.ts` (`fill_from_vault: "audit"`), `src/agent/modes.ts` (`vault_list`, `fill_from_vault`), `scripts/guard.ts` (`openSecret` in `browser-worker.ts`), `test/browser.test.ts`.
- [ ] Change: `fill_from_vault` is two requests. The probe reads the focused control's frame origin, classifies the form's controls, and tags them. It holds no secret. The fill runs after `openSecret` accepts that origin, checks `self.origin` again in the frame, and writes. A login never fills `autocomplete="new-password"` or `"one-time-code"`. A card maps to the `cc-*` tokens. A note fills the focused control. The mask wraps every screenshot.
- [ ] Unit:
  - A focused frame off the allowlist is refused, and no second request is sent. The same holds when the top page is on the allowlist and the frame is not.
  - A login on a read-only browser is refused with the instruction to create a writer.
  - The result, history, audit row, and logs hold no value. Only the fake Kernel sees it.
  - The create request carries no telemetry.
  - `browser_snapshot` and `browser_text` after a fill hold the handle or nothing for tagged fields.
  - A screenshot sends the add-mask script before the capture and the remove-mask script after it, also on failure.
- [ ] Live, in production: store a login for `https://the-internet.herokuapp.com` with its public test account and ask the agent to log in. Pass: the reply reports the secure area, with no approval card. Ask for a screenshot of the form after a fill. Pass: the password field is covered. Start a new task that opens `/secure`. Pass: it loads without a login.
- [ ] Perf: `fill_from_vault`, 6 samples. Fail above 4 times the S8a warm maximum.

#### S8d. Browser images (review-gated)

- [ ] Depends on: S8a. Can run beside S8b and S8c.
- [ ] Files: `src/agent/tools/browser-worker.ts`, `src/agent/browser/images.ts`, `src/worker.ts` (`/artifacts/:id`), `src/agent/reply.ts`, `src/channels/` (Telegram `sendPhoto`, `sendMediaGroup`), `web/src/app.tsx` (render `![label](/artifacts/id)`), `test/browser.test.ts`, `test/telegram.test.ts`.
- [ ] Shape: a `browser_images` row is `{ id, taskId, label, mediaType, byteSize, sha256, key, source }`, with `key` `browser-images/{id}` in R2.
- [ ] Change: `capture_browser_image` reserves a row under the memoized id, captures, checks the media type, and writes the bytes to R2 with their SHA-256. `image_resource` downloads through `browsers.fetch`, so the profile's cookies apply. The coordinator passes images on as `![label](/artifacts/id)`. The Telegram reply removes those references and attaches up to 4 images as one group. `/artifacts/:id` needs the owner's session.
- [ ] Unit: a capture stores one object, also on rerun. `/artifacts/:id` returns 401 without a session. A reply with two references sends one media group and text without them. A fifth image is rejected. An unknown image id is dropped.
- [ ] Live, in production: ask on Telegram for a photo of a product on a shop page. Pass: it arrives as an image, and web chat shows it inline.
- [ ] Perf: `capture_browser_image` for a viewport, 6 samples. Fail above 3 times the S8a cold maximum.
- [ ] Review: the owner checks images on Telegram and the web before S10.
- [ ] README limits: the worker decides when an action is consequential, so `request_approval` is a prompt rule, not a code guard. `playwright_execute` runs model-written code, so a hostile page can make the worker read a filled field. The mask covers the plain, JSON, URL, hex, and base64 forms only. A vault value passes through Kernel's API inside a script.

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
4. **Model-decided approvals (D8, D28).** The worker's prompt decides when to call `request_approval`, so a page that tricks the worker can make it act without asking. Accepted on 2026-11-27. The fallback is a code-level submit guard.
5. **Messages during a browser task.** A message waits until the worker settles, and **Stop** on the card ends a task. The other choice returns from `run_browser` at once and delivers the result as a new input, which needs a second path for routines. Recommendation: keep the parked call and measure task lengths.
6. **The worker's model.** `BROWSER_MODEL` defaults to `MODEL`. Recommendation: try a smaller model once S8b works.

## Unproven

- That an unverified OAuth app keeps its refresh token past 7 days with restricted Gmail scopes. Production is in Testing status, so the owner relinks every 7 days.
- That Exa's `/contents` cannot carry text out. The `audit` row records it and nothing blocks it.
- That the worker calls `request_approval` before every consequential action. Nothing in code checks it (D28).
- That an open live view survives its URL's 10-minute lifetime (S8e).
- That `requestFullscreen()` works in the Claude desktop app's browser pane. The full-page class covers a refusal (S8e).
- What happens when the owner takes over while the worker still acts. A takeover is normally on a waiting task (S8e).
- That the mask stops a value that model-written code reads and re-encodes (S8c).
- That Kernel's audit log does not keep the `code` body of a `playwright.execute` request (D27).
- That `update_id` alone is a safe dedupe key. Telegram picks a random next id after a week with no updates.
- That an approval message hit by a Telegram 429 reaches the owner. The gate records `failed` and does not retry. S10 should retry it.
- One-click deploy with a container (S10).
- That the outbound Worker can mask a streamed body without buffering it. A value can span two chunks (S9).
