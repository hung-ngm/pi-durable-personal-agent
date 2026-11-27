---
name: verify-personal-agent
description: "Drive the pi-durable-personal-agent web app the way its owner does (sign in, chat, Memory page, reminders, Telegram link) and capture proof, on local `wrangler dev` and on the production Worker. Use for the Live check and the Prod check of a plan step, or whenever a change to src/, web/ or migrations/ needs proof beyond `bun run check`."
---

# Verify the personal agent

The app is one Cloudflare Worker that serves a React page and a JSON API. One person, the owner, signs in with an emailed code, then chats and edits what the agent remembers. This skill drives that page in a browser and reads the API back to prove what changed.

Run every command from the repo root. The helper is `.claude/skills/verify-personal-agent/scripts/verify.sh`, called `verify.sh` below.

Read [features/README.md](features/README.md) before you drive anything, then follow the file for the feature you changed.

## Launch

Local. Docker must be running, because `wrangler dev` builds the sandbox image.

1. `bun install`
2. `bun run build`. The Worker serves `dist/web`, so a stale build shows an old page.
3. `bunx wrangler d1 migrations apply DB --local`. It prints "No migrations to apply!" when the sign-in tables are current.
4. Check that port 8787 is free: `lsof -nP -iTCP:8787 -sTCP:LISTEN` prints nothing. If something holds it, another session is using the app. Do not drive or stop that instance. Report it and stop.
5. Start the server with the browser tool's launch config, for example `preview_start {name: "wrangler-dev"}`. Keep the `serverId` it returns. It is the only handle that Cleanup uses. With a tool that has no launch config, run `bun run dev` as a background command and keep its process id.
6. Ready means `verify.sh doctor` prints `DOCTOR OK` and the page at `http://localhost:8787` shows either the text "Sign in with your email. We send you a code." or the heading "Agent".

Local state lives in `.wrangler/state`. It is the owner's own dev data and may already hold chat history, facts and routines. There is no second data directory, so two local instances cannot run side by side.

`.dev.vars` holds the settings. You may list its key names with `cut -d= -f1 .dev.vars` and read the `OWNER_EMAIL` line. Never read or print any other value. Local sign-in needs `OWNER_EMAIL`, `BETTER_AUTH_SECRET`, and `BETTER_AUTH_URL=http://localhost:8787`. Chat also needs `CF_AIG_TOKEN`.

## Doctor

```bash
.claude/skills/verify-personal-agent/scripts/verify.sh doctor
```

It reads only. It checks that `/health` returns 200, that `/api/me` without a cookie returns 401, that `/` serves the web app, and which process holds port 8787, and it prints the commit. It exits non-zero when a check fails. Pass a base URL to check another instance.

`curl` holds no session, so the doctor cannot tell whether the browser is signed in. Check that in the page itself: `fetch('/api/me')` returns 200 with `telegramLinked` when signed in and 401 when not. With the built-in browser that is `javascript_tool` with `await fetch('/api/me').then(r => r.status)`.

Run the doctor first whenever something looks off.

## Drive

Use whichever browser tool the session has. Find elements by the handles below, not by position.

| Handle | What it is |
|---|---|
| text "Sign in with your email. We send you a code." | The sign-in page. Its only input is the textbox "Email", with `type="email"`. |
| button "Send code", then button "Sign in" | The two sign-in steps. The code input is the textbox "Code", with `autocomplete="one-time-code"`. |
| heading "Agent" | You are signed in. |
| links "Chat", "Memory", "Vault" and "Settings" in the navigation "Pages" | The four pages, at `/`, `/memory`, `/vault` and `/settings`. The current one has `aria-current="page"`. Settings holds heading "Google", button "Link Google", and the Telegram card. |
| textbox "Message", button "Send" | The chat composer. "Send" is an arrow icon with a hidden label. |
| text "Connected", "Connecting" or "Offline, retrying" in the header | The chat socket. A badge `span` with no ARIA role, so find it by text. |
| headings "Personal Info", "Profile (N of 100)", "Workstreams (N of 100)", "Routines" | The four Memory sections. |
| textbox with placeholder "A fact or preference", button "Add" | Adds a profile fact. "Add" stays disabled while the box is blank. |
| button "Link Telegram", text "Telegram linked" | The Telegram link state, in the Telegram card on Settings. |
| button "Add a secret", dialog "Add a secret" | On Vault. The button opens the vault form in a dialog. Each secret is an item with its own "Delete". |

Rules that hold for every journey:

- Type into inputs with real key events (click, then type). The page is React, and setting a value directly does not enable the buttons.
- After you open the Memory page, wait for the heading "Personal Info" before you look for anything. The page is empty until `GET /api/memory` answers.
- The chat log stays in the accessibility tree while the Memory page shows. Do not read a chat message as Memory content.
- Read stored state from the signed-in page, for example `await fetch('/api/memory').then(r => r.json())`. It is the same read the Memory page makes.
- Mark everything a run creates with the `MARKER` that `verify.sh run-dir` prints, so Cleanup can find it.
- Find an element again before each click. Pages that poll, such as Memory every 5 s, replace their nodes, and old refs go stale.
- Keep each `javascript_tool` call under 45 s. To wait longer, run several shorter calls.
- Front the tab with `tabs_select` before a screenshot or a click by coordinate.

## Evidence

Start each run with:

```bash
.claude/skills/verify-personal-agent/scripts/verify.sh run-dir
```

It creates `.wrangler/verify/<UTC timestamp>/` and prints `RUN_DIR` and `MARKER`. The folder is gitignored and Cleanup never deletes it. Write one Markdown file per journey there, named after the feature id, with the instance, the commit, and these in order:

1. The doctor output.
2. The state before the action, read from the API.
3. The action, by handle.
4. What the page showed afterwards, as page text or an accessibility snapshot.
5. The side effect, read back from the API (`GET /api/memory`, `GET /api/me`) or from the `wrangler dev` log.

Add a screenshot when the change is visual.

Proof standards:

- Take the owner's path through the page. A `fetch` that writes (`PUT`, `POST`, `DELETE`) is not proof of a UI feature. Use `fetch` to read back only.
- Capture the action and the state it left. A final screen alone is not proof.
- A journey that cannot run reports the failure and the missing precondition. Never shorten a journey to make it pass, and never report an entry point you skipped as verified through another one.
- Prove each channel the change touches where the owner sees it. A path only the owner can drive, such as a Telegram send, is unproven until they do it. Name it in the report with the one action they must take.
- For a URL that can carry a token, such as a live view, print only `new URL(u).origin`. Never print the full URL, even after a regex redaction.
- Perf: start `bunx wrangler tail --format json` before the action, and restart it after each deploy. When it misses Durable Object lines, read Workers Logs in the Worker's Observability tab. Report the first call on a new resource apart from the warm calls, and compare each with the matching baseline.
- `test/worker.ts` swaps the model for a scripted one. That is for `bun run test` only. A run under this skill talks to the real model through AI Gateway.

## Cleanup

1. Remove what the run created: delete every fact that carries the run's `MARKER` with its "Delete" button, forget marked workstreams with "Forget", and ask the agent in chat to delete marked reminders. Confirm with `GET /api/memory` that nothing with the marker is left.
2. Stop the server you started, by its handle: `preview_stop {serverId}`, or kill the process id you kept. Never kill by process name, and never stop a server you did not start.
3. Leave `.wrangler/state`, `.dev.vars` and the browser's sign-in alone. Do not sign out.
4. Confirm that `RUN_DIR` still holds the evidence files.

Run Cleanup after a failed attempt too.

## Production

The production Worker is the URL in `BETTER_AUTH_URL` in `wrangler.jsonc`: `https://pi-durable-personal-agent.prohungnguyenminh.workers.dev`. Drive it only after your commit is live:

1. Run `verify.sh deployed` with `run_in_background`. It polls the push run for `git rev-parse HEAD` every 10 seconds and prints `DEPLOYED <sha>` once the run and its deploy job both end in `success`. It exits 1 if HEAD is not on `origin/main`, if the run fails, or after 900 seconds, which a second argument changes. `gh run watch` can return after the check job, before the deploy.
2. Prove the new code answers before you drive anything. Look for a string, handle or socket frame that only the new code produces.

- There is nothing to launch and nothing to stop.
- Doctor: `verify.sh doctor https://pi-durable-personal-agent.prohungnguyenminh.workers.dev`. If `curl` fails on a local TLS error, open `/health` in the browser and read the page. Do not hand the check to the owner.
- Sign-in: open the URL in the browser. If the heading "Agent" shows, the browser already holds the owner's session, so go on. If the sign-in page shows, enter `OWNER_EMAIL`, choose "Send code", and ask the owner for the 6-digit code from the email. That code is the one thing only the owner can supply. Never ask for, read or type any secret.
- The same handles and journeys apply.
- Production data is the owner's real memory. Write only one fact or one reminder that carries the run's `MARKER`, and delete it in the same run. Never edit Personal Info and never touch a fact, workstream or routine the run did not create.
- Telegram works only here. See [features/telegram-link.md](features/telegram-link.md).

## Helpers

`scripts/verify.sh` is executable and takes three commands:

```bash
.claude/skills/verify-personal-agent/scripts/verify.sh run-dir
.claude/skills/verify-personal-agent/scripts/verify.sh doctor [base-url]
.claude/skills/verify-personal-agent/scripts/verify.sh deployed [timeout-seconds]
```

## Last proved

2026-11-28, commit `5ecfe8c` (U6, style.css deleted). Production: a real reply with the same Markdown, a marked fact added and deleted, `scrollWidth` 375 light and dark on every page. Local: a real chat reply with a three-level bullet list, a numbered list, bold, a link and an sh code block, checked by computed style (disc, circle, square, decimal, underline, 700, monospace); a marked fact added and deleted; the vault dialog opened and closed at 375 px dark; `scrollWidth` 375 on every page. Screenshots from `.wrangler/verify/20261127T163757Z/shots.mjs`, which adds a faked chat Markdown view to the U5 script.

2026-11-28, commit `23836be` (U5). Local: memory fact add, edit, refused empty edit and delete; a workstream edited through the Status Select and forgotten; a vault note added from the "Add a secret" dialog and deleted; the closed setup link; Settings with the Google error alert. Screenshots from `.wrangler/verify/20261127T162001Z/shots.mjs`, which fakes `/api` in Playwright. Production: a marked fact added and deleted, the dialog opened and closed with Escape at 375 px, scrollWidth 375 on every page. Personal Info save is refused by the session's permission classifier even locally, so it was not driven.

2026-11-28, commits `061deed` and `984f1c8` (U4). Local at 375 px in the Browser pane: `dev_risky_echo` approved and denied on the "Approval request" card, and a `dev_vault_echo` note saved from the "Vault setup request" card. Card screenshots and the scroll rerun come from `.wrangler/verify/20261127T154945Z/measure.mjs`, which adds fake approval, browser and setup frames. Production: a task asked to leave its browser open for the owner reached "Waiting for you", then Watch, Full screen, Take over, Hand back and Stop all worked. A Kernel view in a hidden Browser pane shows "The live view disconnected", so show the pane first. A Playwright sign-in that reads `OWNER_EMAIL` from `.dev.vars` is refused, so drive real model flows in the signed-in pane.

2026-11-28, U3. Local: a real reply in the signed-in pane, and scroll numbers from `.wrangler/verify/20261127T152859Z/measure.mjs`, which drives the built app in Playwright Chromium and WebKit with the chat socket and `/api/chat/entries` faked, so paging has 400 entries without model calls. A page in a hidden Browser pane runs no animation frames, so Message Scroller stops following there. Show the pane, or measure in Playwright.

2026-11-28, commit `32e7db6` (U2). Local, from a fresh Playwright profile: sign-in with a refused wrong code then the logged code, `/memory` by URL, Vault then Back to Memory, the Telegram link code on Settings, and `scrollWidth` 375 at 375 px on every page. Production: the new sign-in card signed out, the same routes and Back signed in, 375 px on every page, and "Telegram linked" on Settings. A second browser context, such as Playwright, reaches the sign-in page without signing the owner out. Wait for colour transitions, about 200 ms, before a screenshot after switching light and dark.

2026-11-28, commit `46d157f` (U1), production: a computed-style dump of every element on Chat, Memory, Vault and Settings matched the build before Tailwind, plus profile add and delete and a chat reply with nested lists. Locally, the same dump matched, and memory add, edit and delete, a vault note add, error and delete, Link Google up to Google's page, and the Telegram link code all passed. To compare styles, dump `getComputedStyle` for every element into `localStorage` on the old build, then diff on the new one. Lazy images that have not loaded yet move the boxes below them.

2026-11-27, commit `79ca021`, production: chat paging back to "Start of conversation" at desktop and phone width, the "New messages" pill, and a Markdown reply. Measure scroll movement in a `ResizeObserver` made after the page's own, since `requestAnimationFrame` reads the position before the page corrects it.

Earlier, commit `c5d67fe`, production: doctor, memory `profile-add` and `profile-delete`, chat, and a reminder created, fired and deleted. Earlier the same day: browser tasks and images from web chat, and one Telegram photo, in [features/browser.md](features/browser.md).

Earlier, commit `7a57a4b`, local: chat, Telegram link code and expiry, Personal Info draft, profile add and delete, vault add and delete, and the browser card. Production: the browser card with watch, takeover, full screen and Stop.

The browser pane's `type` action inserts text without key events, so it does not reach a Kernel live view. Use `key` presses inside the view.

Not yet run by anyone following this skill: workstreams, a Telegram media group of 2 to 4 images, a vault login that reaches a secure area, and touch input in a takeover on a phone.
