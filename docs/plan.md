# Implementation plan

[SPEC.md](../SPEC.md) has the requirements. `refs/NOTES.md` (gitignored) has source-verified reference notes. This file covers only the work left. Steps S0 through S8f are built, and the git history holds their design and production evidence. The owner's reviews of S5 (approvals) and S6 (vault) are still open.

## Delivery

Each step lands as small commits on `main` and ends in this order:

1. `bun run check` passes. It needs Docker, because the test pool builds the sandbox image.
2. Push to `main`. `.github/workflows/ci.yml` runs the checks, applies D1 migrations, deploys, and fails unless production `/health` returns 200.
3. The step's **Prod** check passes. Without its own Prod line, the Prod check is the **Live** check (on `wrangler dev`) repeated in production.
4. The last commit message is the handoff: what changed, how production proved it, what comes next.

A step marked **Review** changes how the owner uses the app. It stops after its Live check, and the owner approves the Live screenshots before the push.

A failed Prod check stops all other work. Roll back with `wrangler rollback` only when the step changed no stored data. Otherwise fix forward. A step sets its new secrets with `wrangler secret put` before it deploys.

## Order of work

The web UI moves to shadcn/ui and the shadcn AI Elements patterns in six steps, U1 to U6. S9 sandbox and S10 activity follow.

| Step | What it builds | Depends on | Review |
| --- | --- | --- | --- |
| U1 | Tailwind, shadcn, the new `web/src` layout, the raw-element guard | Nothing | No |
| U2 | Routes, the app header, sign-in, Telegram on Settings | U1 | Review |
| U3 | The chat thread and the composer | U2 | Review |
| U4 | Approval, browser, and vault setup cards in chat | U3 | Review |
| U5 | Memory, Vault, and Settings pages | U2, and U4 for the vault form | Review |
| U6 | Deletes `style.css` and the guard's legacy list | U2 to U5 | No |
| S9 | Sandbox | Nothing | No |
| S10 | Activity page, README, deploy button | U6, S9 | Review |

S9 touches `src/sandbox/`, `src/agent/`, `wrangler.jsonc`, and no file under `web/`. It can land between any two U steps. The memory and settings parts of U5 need only U2. Every other U step needs the one before it, because each one changes files that the next one builds on.

## Target layout of `web/`

U1 moves the files. U2 to U5 rebuild them on shadcn components. U6 deletes what is left of the old CSS.

```text
components.json            repo root, like OpenInstinct, beside package.json
web/
  index.html
  tsconfig.json            paths: @web/* -> src/*
  vite.config.ts           react(), tailwindcss(), alias @web
  src/
    main.tsx
    app.tsx                route table, sign-in gate, header
    globals.css            Tailwind 4, shadcn tokens, dark variant
    components/ui/         copied by the shadcn CLI, owned by us
    lib/
      utils.ts             cn()
      store.ts             store, query, useQuery, clock
      http.ts              sendJson(), the one JSON fetch helper
      router.ts            path store, navigate(), Link
    shell/header.tsx
    sign-in/page.tsx
    chat/                  page, thread, rows, markdown, composer, approval, store
    browser/               card, live-view, viewer
    vault/                 page, form, setup-card
    memory/                page and one file per section
    settings/              page, google, telegram
```

There is no `ai-elements` folder. The shadcn AI Elements are compositions of `components/ui` parts, so each pattern is composed in the feature folder that uses it.

| Today in `web/src` | After U6 | shadcn parts |
| --- | --- | --- |
| `app.tsx` header and tabs | `app.tsx`, `shell/header.tsx`, `lib/router.ts` | `button` as links, `badge` |
| `app.tsx` `SignIn` | `sign-in/page.tsx` | `card`, `field`, `input`, `input-otp`, `button` |
| `app.tsx` `TelegramLink` | `settings/telegram.tsx` | `card`, `button` |
| `app.tsx` composer | `chat/composer.tsx` | Prompt Input pattern: `input-group` |
| `chat-log.tsx` log, rows, pill, sentinel | `chat/thread.tsx`, `chat/rows.ts` | Chat pattern: `message-scroller`, `message`, `bubble`, `marker` |
| `chat-log.tsx` `Approval` | `chat/approval.tsx` | Confirmation pattern: `item`, `button` |
| `markdown.tsx` | `chat/markdown.tsx` | Tailwind typography classes, a `pre` styled like Code Block |
| `chat-store.ts` | `chat/store.ts` | None |
| `browser-card.tsx`, `viewer.ts`, `live-view.ts` | `browser/card.tsx`, `browser/viewer.ts`, `browser/live-view.ts` | Subagent pattern header: `trace`, `badge`. Then `card`, `button-group`, `alert` |
| `vault.tsx` | `vault/page.tsx`, `vault/form.tsx`, `vault/setup-card.tsx` | `field`, `input`, `toggle-group`, `item`, `dialog`, `empty`, `alert` |
| `memory.tsx` | `memory/*.tsx` | `field`, `input`, `textarea`, `select`, `item`, `badge`, `empty`, `alert` |
| `settings.tsx` | `settings/*.tsx` | `card`, `button`, `alert` |
| `store.ts` | `lib/store.ts` | None |
| `style.css` | `globals.css` | Tailwind 4 and the shadcn neutral tokens |

## Decisions for the steps left

Numbers continue from earlier commits. The git history holds the decisions already built. D9 to D14 shape S9.

| # | Decision | Why | Rejected |
| --- | --- | --- | --- |
| D9 | Vault values never enter the sandbox. Sandbox code sends the handle in a request header. The outbound Worker swaps in the value only for an origin on the allowlist, and runs `mask()` over the headers and body of that response. | A host that echoes headers would otherwise put the value in stdout, `/workspace`, and the R2 backup. | Secrets as sandbox environment variables. |
| D10 | A new sandbox host is approved through the gated tool `sandbox_allow_host`. Egress to an unknown host fails fast with 403. | One approval mechanism. | Holding the request open until the owner answers. |
| D11 | Sandbox files persist by `DirectoryBackup` of `/workspace` to R2. | Container snapshots expire after 30 days and never pick up a new image. | Snapshots as the only durable layer. |
| D12 | A handle becomes a value in two sinks only: browser `fill_from_vault` (built) and the sandbox header swap. `openSecret(name, sink)` in `src/agent/vault/` is the only decrypt-for-use function. `scripts/guard.ts` allows only those two callers plus the localhost dev tool. | A handle substituted into any argument would let an injected `send_email` carry a secret out. | Substituting `{{vault:name}}` in every tool argument. |
| D13 | The allowlist is the approval. `fill_from_vault` is `"audit"` in `POLICY`. The sandbox header swap is no tool call, so the outbound Worker writes its own `audit` row. | The approval hash covers `{tool, args}`, and the session id changes each task, so every login would need a tap and routines would stall. | Approving each use. Remembered approvals per secret and origin. |
| D14 | One allowlist per secret: a sorted list of exact `https` origins, no wildcards. The browser compares the origin of the frame that receives the value. The sandbox compares the request origin. | One rule for both sinks. A cross-origin iframe on an allowlisted page must not get the value. | Host suffix matching. Separate lists per sink. |
| D20 | shadcn/ui in the `base-nova` style, on Base UI. `components.json` sits at the repo root. One alias, `@web/*`, maps to `web/src/*` in `web/tsconfig.json`, the root `tsconfig.json`, `web/vite.config.ts`, and `vitest.config.ts`. | OpenInstinct uses `base-nova` with the same root layout. One alias resolves the same way in Vite, `tsc`, and the Workers test pool, and cannot be mistaken for Worker code. | `radix-*` styles. The `@/` alias. |
| D21 | Message Scroller replaces the `column-reverse` log and the ResizeObserver hold in `chat-log.tsx`. Three rules bind its use. The edge row, "Start of conversation" or the load sentinel, sits in `MessageScrollerViewport` before `MessageScrollerContent`. Every `MessageScrollerItem` sets `scrollAnchor={false}`. Our copy of `message-scroller.tsx` drops `content-visibility` and `contain-intrinsic-size` from the item. The "New messages" pill and the load trigger stay our own code, in a scroll handler, a ref callback, and a store. | A throwaway prototype measured it in Chromium and WebKit at 728 px and 343 px. With the three rules, each page moved the first visible row by at most 0.5 px, and a stream or an append while scrolled up moved the reader 0 px. Breaking a rule moved the reader 8,263 to 27,756 px per page (edge row inside Content), up to 1,866 px on an append (`scrollAnchor`), or 120 px per page in WebKit (`content-visibility`). The cost is a one-frame lag at the bottom: 5 or 6 of 340 frames show a gap of 22 to 23 px while a reply streams, and the reply ends at 0 px. | Keeping the hand-written log inside shadcn markup. It has no lag at the bottom, but it stays our own scroll code, and it drifts 22 px in WebKit while a reply streams and the owner reads older messages. `use-stick-to-bottom`. |
| D22 | Model Markdown keeps `shared/markdown.ts`. `web/src/chat/markdown.tsx` renders its tree with Tailwind classes and renders code in a `pre` styled like Code Block. | One parser for web and Telegram, and no path for model HTML. Streamdown parses raw HTML through `rehype-raw`, allows every image prefix by default, and renders Mermaid through `dangerouslySetInnerHTML`. | Streamdown. `react-markdown`. |
| D23 | Copied components obey the same guard as our code: no effect hooks and no HTML sinks. A copied file that breaks it is rewritten when it is added. Effects inside npm packages, such as `@base-ui/react`, `@shadcn/react`, and `input-otp`, are allowed. `sidebar`, `sonner`, and the Vite theme provider are not used. | One rule for every file under `web/src`. Of the components U1 to U5 add, none has an effect or an HTML sink in its copied source. | Exempting `components/ui` from the guard. |
| D24 | The guard refuses a raw `button`, `input`, `select`, `textarea`, or `table` element outside `web/src/components/ui`. U1 adds the rule with a `LEGACY_UI` list of the files not yet rebuilt. Each U step deletes its files from the list. U6 deletes the list. | The list shows what is left, and once it is gone the code cannot drift back. | A checklist in this file. |
| D25 | Dark mode follows `prefers-color-scheme` through `@custom-variant dark (@media (prefers-color-scheme: dark))`. There is no theme provider and no toggle. | Same behavior as today with no script. The Vite template's theme provider has three effects. | A `.dark` class with a toggle. `next-themes`. |
| D26 | Routes come from a path store in `web/src/lib/router.ts`. The store's start function listens for `popstate`. `navigate()` calls `history.pushState`, and `Link` is a `Button` that renders an `a`. The chat stays mounted and hidden off its route. | Four routes need no router library. A store keeps effects out. A hidden chat keeps its scroll position and its socket. | TanStack Router. wouter. Tabs with no URL, as today. |
| D27 | No AI SDK, React Query, or tRPC. Components take our own types, such as `TranscriptItem`, `ApprovalCard`, `BrowserCard`, and `VaultSetup`, and read our stores. | `chat/store.ts` and `lib/store.ts` already do that work. The AI Elements patterns import `ai` only in their demos. | Mapping transcripts onto `UIMessage`, as OpenInstinct does. |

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
- `dev_risky_echo` and `dev_vault_echo` exist only when `BETTER_AUTH_URL` is on `localhost`. Use them for local approval and vault setup checks.

**Web app**
- The chat socket carries whole-list frames, `approvals`, `setups`, and `browser`, pushed by `UserAgent.#broadcast` when the rows change. The thread renders them below the messages.
- `lib/store.ts` has `store`, `query`, `useQuery`, and `clock`. `chat/store.ts` owns the chat socket and the `ConversationTranscript`. `browser/viewer.ts` is the live-view state machine, and `browser/live-view.ts` holds its store and DOM actions. Until U1 these files sit flat in `web/src`.
- The Worker serves `dist/web` with `not_found_handling: "single-page-application"`, so `/memory`, `/vault`, and `/settings` load the app. The vault setup link is `/vault?setup=<id>`. Google linking returns to `/settings`, with `?error=<code>` on failure.
- Copied shadcn files compile under the strict `web/tsconfig.json`, including `exactOptionalPropertyTypes`. When `bunx --bun shadcn add <name>` writes a file that fails `bun run check`, make the smallest edit that passes and keep it. A later `shadcn add --overwrite` needs the same edit, and `git diff` shows it.
- The shadcn skill lives in `.claude/skills/shadcn`. It loads in projects with a `components.json`. `skills-lock.json` pins its source commit.
- Tests render components with `renderToStaticMarkup` inside the Workers pool, as `test/markdown.test.ts` does. There is no DOM test runner.
- `.claude/skills/verify-personal-agent` finds elements by visible handle: button and textbox names, the heading "Agent", and the connection text. A step that changes a handle updates that skill in the same commit.
- References: OpenInstinct at `refs/OpenInstinct` (MIT) for layout, tokens, and test style. The shadcn chatbot template at `github.com/shadcn-ui/chatbot-template` for the Chat pattern. OpenInstinct's `web/components/ai-elements` is the older Vercel AI SDK Elements set (Apache-2.0). Do not copy from it.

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

The bundle baseline for every U step's Perf check was measured with `bun run build` at `13f710d`: JS 236.7 kB, 74.3 kB gzipped, and CSS 5.6 kB, 1.8 kB gzipped. Each step reports the gzipped size of every file in `dist/web/assets`. The budgets below are estimates, not measurements. A step that goes over its budget splits the Memory, Vault, and Settings pages out with `React.lazy` before it lands.

### U1. Foundation and layout

- [ ] Depends on: nothing.
- [ ] Files: `package.json`, `bun.lock`, `components.json`, `tsconfig.json`, `vitest.config.ts`, `biome.json`, `web/vite.config.ts`, `web/tsconfig.json`, `web/index.html`, every file under `web/src` (moved), `scripts/guard.ts`, `test/viewer.test.ts`, `test/markdown.test.ts`.
- [ ] Change:
  1. Move each file to its place in the target layout with `git mv`, and change only its imports. Commit the moves alone, so the diff shows renames.
  2. Add `sendJson()` in `web/src/lib/http.ts`, and move every caller onto it: `postJson` in `app.tsx`, `send` in `memory.tsx`, `postTask` in `live-view.ts`, and the inline JSON calls in `vault.tsx` and `settings.tsx`. Delete the old helpers in the same commit.
  3. Add `tailwindcss@4.3.5`, `@tailwindcss/vite@4.3.5`, and `shadcn@4.23.1` as exact dev dependencies. Run `bunx --bun shadcn init` with style `base-nova`, base color `neutral`, CSS variables on, and the CSS file `web/src/globals.css`. Set the aliases to `@web/components`, `@web/components/ui`, `@web/lib`, `@web/lib/utils`, and `@web/hooks`. If `init` does not detect the Vite app in `web/`, write `components.json` by hand from the shadcn manual installation page. The style adds `@base-ui/react`, `class-variance-authority`, `cn`, `lucide-react`, and `tw-animate-css`. Pin each one to an exact version. `web/src/lib/utils.ts` re-exports `cn` from the `cn` package.
  4. In `globals.css`, replace shadcn's `.dark` variant with the media variant from D25, and put the dark tokens under `@media (prefers-color-scheme: dark)`. Import `style.css` after `globals.css`. Tailwind keeps its base styles in a cascade layer, and `style.css` has none, so the old rules still win on pages not yet rebuilt.
  5. Turn on `css.parser.tailwindDirectives` in `biome.json`.
  6. Add the D24 raw-element rule to `scripts/guard.ts`, with `LEGACY_UI` listing every file that renders one of those elements today.
  7. Update the web paths under **Facts** in this file.
- [ ] Result: the app looks and works as before. `bunx --bun shadcn info --json` reports `base-nova` and the `@web` aliases, and `bunx --bun shadcn add button` writes `web/src/components/ui/button.tsx`, which imports `cn` from `@web/lib/utils`.
- [ ] Unit: the existing tests pass on the moved files. The guard refuses a raw `<button>` in a file that is not in `LEGACY_UI`. Prove it once with a scratch file, then delete the file.
- [ ] Live: every journey in `verify-personal-agent` passes on `wrangler dev` with its current handles.
- [ ] Perf: bundle sizes against the baseline. Fails if JS grows by more than 5 kB gzipped, because U1 ships no new component. Fails if CSS passes 15 kB gzipped.

### U2. Routes, header, and sign-in

- [ ] Depends on: U1.
- [ ] Files: `web/src/app.tsx`, `web/src/lib/router.ts`, `web/src/shell/header.tsx`, `web/src/sign-in/page.tsx`, `web/src/settings/page.tsx`, `web/src/settings/telegram.tsx`, `web/src/components/ui/` (`button`, `card`, `field`, `label`, `input`, `input-otp`, `badge`, `separator`), `web/src/style.css`, `scripts/guard.ts` (`LEGACY_UI`), `.claude/skills/verify-personal-agent/`, a new `test/web-shell.test.ts`.
- [ ] Change: the D26 router with the routes `/`, `/memory`, `/vault`, and `/settings`. An unknown path shows the chat. The header holds the heading "Agent", one `Link` per page with `aria-current="page"` on the current one, and a `Badge` with "Connected", "Connecting", or "Offline, retrying". **Link Telegram** moves from the header to a Telegram card on Settings. Sign-in is a `Card` with a `Field` and `Input` for the email, then `InputOTP` with six slots and `autoComplete="one-time-code"`. Delete the matching rules from `style.css`.
- [ ] Result: each page opens at its own URL, the back button returns to the page before it, and a reload keeps the page.
- [ ] Unit: the route parser maps `/vault?setup=abc` to the vault page with that setup id, and maps an unknown path to the chat. A static render of the header marks the current page. A static render of sign-in shows **Send code**, then **Sign in** with the one-time-code input.
- [ ] Live: sign in from a fresh browser profile. Open `/memory` by URL. Go to Vault, press the back button, and land on Memory. Link Telegram from Settings and see the code. At 375 px wide, `document.documentElement.scrollWidth` is at most 375 on every page. Take light and dark screenshots of sign-in and the header.
- [ ] Prod: the Live check, plus linking Telegram end to end from Settings.
- [ ] Perf: fails if JS passes 110 kB gzipped.

### U3. Chat thread and composer

- [ ] Depends on: U2.
- [ ] Files: `web/src/chat/` (`page.tsx`, `thread.tsx`, `rows.ts`, `markdown.tsx`, `composer.tsx`), `web/src/components/ui/` (`message-scroller`, `message`, `bubble`, `marker`, `input-group`, `alert`, `spinner`), `package.json` (`@shadcn/react@0.3.1`), `web/src/style.css`, `scripts/guard.ts` (`LEGACY_UI`), `test/markdown.test.ts`, a new `test/chat-thread.test.ts`.
- [ ] Change: the thread follows the shadcn Chat pattern under the three D21 rules. `MessageScrollerProvider` has `autoScroll`, and `MessageScrollerViewport` has `preserveScrollOnPrepend`. Each entry is a `MessageScrollerItem` with the entry id as its `messageId` and `scrollAnchor={false}`.
  - Messages are `Message` and `Bubble`, aligned to the end for the owner. "via Telegram" sits in the message footer.
  - The edge row sits in the viewport before the content. It is a `Marker` with "Start of conversation" when the first entry is loaded, and otherwise the load sentinel with a ghost **Load earlier** `Button`. The load trigger stays an IntersectionObserver in a ref callback.
  - The vault saved and dismissed notes are `Marker` rows. **Show missed messages** is a ghost `Button` in its own row.
  - "Thinking" uses the shadcn `shimmer` class. A run failure is an `Alert` with the destructive variant.
  - The "New messages" pill is our own label inside `MessageScrollerButton`, shown only while something unread sits below. Its unread state is a store updated from the viewport's `onScroll` handler, as `holdReader` does today.
  - In our copy of `message-scroller.tsx`, delete `content-visibility` and `contain-intrinsic-size` from `MessageScrollerItem`.
  - Owner messages not yet placed in the transcript render as dimmed owner messages.
  - The composer follows the Prompt Input pattern: a `form` around `InputGroup`, `InputGroupTextarea` with the placeholder "Message", and an `InputGroupButton` named **Send**. Enter sends, Shift+Enter adds a line, and Enter during IME composition does nothing.
  - `rows.ts` holds the pure code from `chat-log.tsx` that turns `TranscriptItem`s and the `pi.live` doc into rows.
  - Delete `holdReader`, the `scroll` store, and the `column-reverse` CSS.
- [ ] Result: the chat looks like the shadcn Chat pattern and scrolls as it does today.
- [ ] Unit: a static render of the thread from a fake `TranscriptView` shows "Start of conversation", owner and agent messages in order, a vault note, a pending owner message, and a run failure. The existing Markdown payload tests still render inert text.
- [ ] Live, at viewport heights 728 px and 343 px:
  - The chat opens at the newest message with no visible jump.
  - Scroll up to the first message. Each loaded page moves the first visible row by at most 1 px.
  - While scrolled up, a streaming answer moves the reader by at most 1 px and shows "New messages". Tapping it lands at the bottom and hides it.
  - At the bottom, a streaming answer ends at 0 px from the bottom, and no frame shows a gap above 24 px.
  - Switch to Memory and back. The chat keeps its scroll position.
  - Repeat the paging and the scrolled-up stream in the iOS Simulator's Safari.
- [ ] Perf: the Live scroll numbers above, against S8f's 0 px and the prototype's 0.5 px. Read them in a ResizeObserver created after the app's own observers, which runs last before paint. `requestAnimationFrame` reads a state that is never painted, and it showed 26 px of movement where the painted page moved 1.5 px. Fails if JS passes 125 kB gzipped.

### U4. Cards in the chat

- [ ] Depends on: U3.
- [ ] Files: `web/src/chat/approval.tsx`, `web/src/browser/card.tsx`, `web/src/vault/form.tsx`, `web/src/vault/setup-card.tsx`, `web/src/components/ui/` (`item`, `card`, `button-group`, `trace`, `collapsible`, `toggle-group`), `web/src/style.css`, `scripts/guard.ts` (`LEGACY_UI`), a new `test/chat-cards.test.ts`.
- [ ] Change:
  - An approval follows the Confirmation pattern: an `Item` that names the tool, the arguments in a `pre`, the expiry note, and `ItemActions` with **Deny** and **Approve**.
  - A browser card is a `Card` with a Subagent-style header: a `TraceLine` whose status is `running` while the worker works and `pending` while it waits for the owner. The domains and the timer go in the description. The buttons go in a `ButtonGroup`, and a failed stop is an `Alert`. The iframe, `viewer.ts`, and `live-view.ts` keep their behavior.
  - The vault form uses `FieldGroup`, `Field`, `Input`, and a `ToggleGroup` for the kind. The chat setup card wraps it in a `Card`.
- [ ] Result: every card in the chat uses the same shadcn parts as the messages around it.
- [ ] Unit: a static render of an approval with long arguments shows **Approve** and **Deny** and the expiry time. A static render of the vault form with no origins shows the warning that the agent cannot use the secret. `test/viewer.test.ts` passes unchanged.
- [ ] Live: with `dev_risky_echo`, approve one request and deny another. With `dev_vault_echo`, save a secret from the chat card and see the saved note. Check both at 375 px.
- [ ] Prod: run one browser task. Watch it, go full screen, take over, hand back, and stop it from its card. Approve one email to yourself over Telegram and see the web card disappear.
- [ ] Perf: fails if JS passes 135 kB gzipped.

### U5. Memory, Vault, and Settings pages

- [ ] Depends on: U2. The Vault page also needs U4's vault form.
- [ ] Files: `web/src/memory/`, `web/src/vault/page.tsx`, `web/src/settings/`, `web/src/components/ui/` (`textarea`, `select`, `dialog`, `empty`, `alert`), `web/src/style.css`, `scripts/guard.ts` (`LEGACY_UI`), `.claude/skills/verify-personal-agent/`, a new `test/pages.test.ts`.
- [ ] Change:
  - Memory keeps its four `h2` headings: "Personal Info", "Profile (N of 100)", "Workstreams (N of 100)", and "Routines". Personal Info is a `FieldGroup` in two columns from the `sm` breakpoint up. Facts, workstreams, and routines are `Item` lists with a `Badge` for status. A workstream edit uses `Select` and `Textarea`. An empty list is an `Empty`.
  - Vault lists secrets as `Item`s with **Delete**. **Add a secret** opens a `Dialog` holding the vault form. `/vault?setup=<id>` shows the request card at the top.
  - Settings has a Google card and the Telegram card from U2.
  - Every error is an `Alert`.
- [ ] Result: every page is built from shadcn parts, and every page works at 375 px.
- [ ] Unit: a static render of the memory sections from fake data shows the four headings with their counts. A static render of the vault list shows each handle, its origins, and **Delete**.
- [ ] Live: the verify skill's memory, vault, and settings journeys, at desktop width and at 375 px, in light and dark.
- [ ] Perf: fails if JS passes 150 kB gzipped.

### U6. Delete the old CSS and the legacy list

- [ ] Depends on: U2 to U5.
- [ ] Files: `web/src/style.css` (deleted), `web/src/globals.css`, `scripts/guard.ts`, `docs/plan.md`.
- [ ] Change: delete `style.css` and its import. Delete `LEGACY_UI`, so the raw-element rule covers every file outside `components/ui`. Add a guard check that every file in `web/src/components/ui` is imported by some file outside it, and delete any copied component that nothing uses.
- [ ] Result: no hand-written CSS is left besides `globals.css`.
- [ ] Unit: `bun run guard` passes. A raw `<button>` in any feature file fails it.
- [ ] Live: the full verify skill walk at desktop width and 375 px, in light and dark.
- [ ] Perf: fails if JS passes 150 kB gzipped or CSS passes 25 kB gzipped.

### What S9 uses from S6

- `openSecret(name, { kind: "browser" | "sandbox", origin })` in `src/agent/vault/vault.ts` returns the payload, or refuses an origin off the allowlist. The guard allows it only in `src/agent/vault/`, `src/agent/tools/dev.ts`, and `src/agent/tools/browser-worker.ts`. S9 adds one caller.
- `maskExtension` in `src/agent/vault/hooks.ts` masks the output of every registered tool. The sandbox outbound Worker runs outside the Durable Object and builds its own mask with `compileMask`.
- Handles are `{{vault:name}}`, with names matching `NAME_PATTERN` in `src/agent/vault/parse.ts`. `canonicalOrigin` there is the D14 origin rule.

### S9. Sandbox

- [ ] Files: `src/sandbox/`, `src/agent/tools/sandbox.ts`, `wrangler.jsonc`, `package.json` (`@cloudflare/sandbox@1.0.3`). S9 also adds its own entries to `src/agent/modes.ts`, `src/agent/approvals/policy.ts`, `src/agent/db.ts`, and `scripts/guard.ts`.
- [ ] Change: one sandbox per owner, with exec, read, write, and expose port. Backup and restore (D11). Egress (D9, D10). No model key in the image, environment, or outbound path.
- [ ] Unit: try the real container in the test pool first, else fake it behind `exec`. A blocked host returns 403. `sandbox_allow_host` pauses for approval. A header handle is swapped only for an allowlisted origin. An echoed swapped header reaches the sandbox as the handle. The container environment holds no secret.
- [ ] Live, in `wrangler dev` with Docker: write a file, stop and start the sandbox, read it back. Run `env` and `curl` to an unlisted host. Pass: no key, and a 403.
- [ ] Perf: cold start and restore of a 100 MB workspace against the baseline.

### S10. Activity page, README, deploy button

- [ ] Depends on: U6 and S9.
- [ ] Files: `web/src/activity/`, `web/src/components/ui/` (`table`, `tabs`, and others as needed), `README.md`, `package.json` (`cloudflare.bindings` descriptions).
- [ ] Change: one page at `/activity` lists audit rows, pending approvals, routines, browser tasks, and sandbox sessions, built from `components/ui`. The README covers every secret, the token scopes, and the limits.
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
6. **Tool calls in the chat.** The thread shows only text today. The AI Elements Tool and Trace patterns could show each tool call with its status. Recommendation: after U6, a step that shows the tool name and status only. Tool output can be long, and it holds masked text.
7. **Syntax highlighting.** shadcn's Code Block adds Shiki highlighting and a copy button. It costs a lazily loaded Shiki bundle and a rewrite of its two effects (D23). Recommendation: skip it until the owner reads code in chat often.
8. **Brand.** U1 ships the shadcn neutral tokens and the system font. OpenInstinct adds its own fonts, a blue primary, and status colors. Recommendation: keep the defaults until the owner asks for a look.
9. **The one-frame lag at the bottom (D21).** While a reply streams at the bottom, Message Scroller follows one frame late, so a new line can show a 23 px gap for one frame. Today's log has no lag. Recommendation: accept it, and judge it in the U3 review on a phone. If it shows, U3 keeps today's bottom-follow code beside Message Scroller.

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
- That the chat holds still on a real iPhone. S8f measured the `column-reverse` log on the iOS 18.1 simulator. U3 replaces it. The D21 prototype measured Message Scroller in Chromium and headless WebKit, not iOS Safari.
- That `InputOTP` accepts the code from iOS's one-time-code suggestion for an emailed code.
