# Implementation plan

[SPEC.md](../SPEC.md) has the requirements. `refs/NOTES.md` (gitignored) has source-verified reference notes. This file covers only the work left. Steps S0 through S8f and the web UI steps U1 to U6 are built, and the git history holds their design and production evidence. The owner's reviews of S5 (approvals) and S6 (vault) are still open.

## Delivery

Each step lands as small commits on `main` and ends in this order:

1. `bun run check` passes. It needs Docker, because the test pool builds the sandbox image.
2. Push to `main`. `.github/workflows/ci.yml` runs the checks, applies D1 migrations, deploys, and fails unless production `/health` returns 200.
3. The step's **Prod** check passes. Without its own Prod line, the Prod check is the **Live** check (on `wrangler dev`) repeated in production.
4. The last commit message is the handoff: what changed, how production proved it, what comes next.

A step marked **Review** changes how the owner uses the app. It stops after its Live check, and the owner approves the Live screenshots before the push.

A failed Prod check stops all other work. Roll back with `wrangler rollback` only when the step changed no stored data. Otherwise fix forward. A step sets its new secrets with `wrangler secret put` before it deploys.

## Order of work

| Step | What it builds | Depends on | Review |
| --- | --- | --- | --- |
| S9 | Sandbox | Nothing | No |
| S10 | Activity page, README, deploy button | S9 | Review |

S9 touches `src/sandbox/`, `src/agent/`, `wrangler.jsonc`, and no file under `web/`.

## Target layout of `web/`

U1 to U6 built this layout on shadcn components. `globals.css` is the only hand-written CSS. S10 adds `activity/`.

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
      router.tsx           path store, parseRoute(), navigate(), Link
      me.ts                the /api/me query
    shell/header.tsx
    sign-in/page.tsx
    chat/                  page, thread, rows, markdown, composer, approval, store
    browser/               card, live-view, viewer
    vault/                 page, form, setup-card
    memory/                page and one file per section
    settings/              page, google, telegram
```

There is no `ai-elements` folder. The shadcn AI Elements are compositions of `components/ui` parts, so each pattern is composed in the feature folder that uses it.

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
| D24 | The guard refuses a raw `button`, `input`, `select`, `textarea`, or `table` element outside `web/src/components/ui`. The guard also fails a file in `components/ui` that no file outside the folder imports, directly or through another used component. | The code cannot drift back to raw elements, and no copied component sits unused. | A `LEGACY_UI` list, deleted in U6. A checklist in this file. |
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
- `lib/store.ts` has `store`, `query`, `useQuery`, and `clock`. `chat/store.ts` owns the chat socket and the `ConversationTranscript`. `browser/viewer.ts` is the live-view state machine, and `browser/live-view.ts` holds its store and DOM actions.
- The Worker serves `dist/web` with `not_found_handling: "single-page-application"`, so `/memory`, `/vault`, and `/settings` load the app. The vault setup link is `/vault?setup=<id>`. Google linking returns to `/settings`, with `?error=<code>` on failure.
- Run the CLI as `bunx shadcn@4.23.1`. `bunx --bun shadcn` fails under Bun 1.4.4, whose `undici` has no `EnvHttpProxyAgent`. `init` cannot detect the app in `web/`, so `components.json` was written by hand. `add` writes `cn` imports from the `cn` package, not from `@web/lib/utils`.
- `biome.json` turns off `a11y/useSemanticElements` for `web/src/components/ui`, because shadcn puts `role="group"` and `role="separator"` on `div`s. `label.tsx` names `htmlFor` and `children` so `noLabelWithoutControl` sees them.
- A `Button` with `render={<a />}` and `nativeButton={false}` gets `role="button"` from Base UI. `Link` sets `role="link"`, which overrides it.
- Copied shadcn files compile under the strict `web/tsconfig.json`, including `exactOptionalPropertyTypes`. When `bunx shadcn@4.23.1 add <name>` writes a file that fails `bun run check`, make the smallest edit that passes and keep it. A later `shadcn add --overwrite` needs the same edit, and `git diff` shows it.
- The shadcn skill lives in `.claude/skills/shadcn`. It loads in projects with a `components.json`. `skills-lock.json` pins its source commit.
- Tests render components with `renderToStaticMarkup` inside the Workers pool, as `test/markdown.test.ts` does. There is no DOM test runner. A test whose imports touch DOM globals, such as `location` or `WebSocket`, lives in `test/web/`. The root `tsconfig.json` excludes that folder and `web/tsconfig.json` includes it, so it typechecks with the DOM library. `react-dom/server` prints some attribute names in camel case, such as `autoComplete`, so match attributes without case.
- `lib/store.ts` passes `get` as the server snapshot too, so tests can render a component that reads a store with `renderToStaticMarkup`.
- `input-group.tsx` drops the addon's `onClick` focus helper, which failed Biome's `useKeyWithClickEvents` and only found an `input`.
- A page in a hidden Browser pane runs no animation frames, so Message Scroller does not follow there. Measure scrolling in Playwright or with the pane shown.
- `main.tsx` imports only `globals.css`. Tailwind's preflight resets margins, list markers, link underlines and heading weight, so a component sets each one with classes. `chat/markdown.tsx` picks the bullet by depth: disc, then circle, then square at any deeper level, counting ordered lists too. `test/markdown.test.ts` asserts it.
- `collapsible.tsx` stays because `trace.tsx` imports it, and `browser/card.tsx` uses `trace.tsx`. The guard counts that transitive use.
- An `sr-only` label is `position: absolute`. Inside a scroller with no positioned ancestor it extends the document, so `Page` in `shell/page.tsx` is `relative`.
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

U1 to U6 are done in production, U6 at `5ecfe8c`. At U6 the first load is JS 117.9 kB gzipped (`index` 87.8, `alert` 20.8, `badge` 8.6, `textarea` 0.4, `rolldown-runtime` 0.4) and CSS 14.8 kB gzipped. The Memory, Vault and Settings pages load with `React.lazy`: the largest page chunk is 25.9 kB, and the Dialog chunk 15.2 kB. S10 keeps the budget of JS 150 kB and CSS 25 kB gzipped on first load.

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

- [ ] Depends on: S9.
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
6. **Tool calls in the chat.** The thread shows only text today. The AI Elements Tool and Trace patterns could show each tool call with its status. Recommendation: a step that shows the tool name and status only. Tool output can be long, and it holds masked text.
7. **Syntax highlighting.** shadcn's Code Block adds Shiki highlighting and a copy button. It costs a lazily loaded Shiki bundle and a rewrite of its two effects (D23). Recommendation: skip it until the owner reads code in chat often.
8. **Brand.** U1 ships the shadcn neutral tokens and the system font. OpenInstinct adds its own fonts, a blue primary, and status colors. Recommendation: keep the defaults until the owner asks for a look.
9. **The one-frame lag at the bottom (D21).** While a reply streams at the bottom, Message Scroller follows one frame late. U3 measured 4 to 10 of about 350 frames with a gap of 22 to 23 px, and none over 24 px. Recommendation: accept it unless the owner sees it on a phone.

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
- That the chat holds still on a real iPhone or in iOS Safari. U3 measured Message Scroller in Chromium and Playwright WebKit only. The iOS simulator's Safari had no session and no way to run the measurement script.
- That approving an email over Telegram removes the web approval card after U4. It needs the owner's phone. The owner asks the agent to email themselves and taps Approve in Telegram while web chat is open.
- That `InputOTP` accepts the code from iOS's one-time-code suggestion for an emailed code.
