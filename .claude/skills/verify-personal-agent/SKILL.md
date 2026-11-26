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
| text "Sign in with your email. We send you a code." | The sign-in page. Its only input has `type="email"`. |
| button "Send code", then button "Sign in" | The two sign-in steps. The code input has `autocomplete="one-time-code"`. |
| heading "Agent" | You are signed in. |
| buttons "Chat" and "Memory" | The two pages. |
| textbox "Message", button "Send" | The chat composer. |
| status "Connected", "Connecting" or "Offline, retrying" | The chat socket. |
| headings "Personal Info", "Profile (N of 100)", "Workstreams (N of 100)", "Routines" | The four Memory sections. |
| textbox "A fact or preference", button "Add" | Adds a profile fact. |
| button "Link Telegram", text "Telegram linked" | The Telegram link state. |

Rules that hold for every journey:

- Type into inputs with real key events (click, then type). The page is React, and setting a value directly does not enable the buttons.
- After you open the Memory page, wait for the heading "Personal Info" before you look for anything. The page is empty until `GET /api/memory` answers.
- The chat log stays in the accessibility tree while the Memory page shows. Do not read a chat message as Memory content.
- Read stored state from the signed-in page, for example `await fetch('/api/memory').then(r => r.json())`. It is the same read the Memory page makes.
- Mark everything a run creates with the `MARKER` that `verify.sh run-dir` prints, so Cleanup can find it.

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
- `test/worker.ts` swaps the model for a scripted one. That is for `bun run test` only. A run under this skill talks to the real model through AI Gateway.

## Cleanup

1. Remove what the run created: delete every fact that carries the run's `MARKER` with its "Delete" button, forget marked workstreams with "Forget", and ask the agent in chat to delete marked reminders. Confirm with `GET /api/memory` that nothing with the marker is left.
2. Stop the server you started, by its handle: `preview_stop {serverId}`, or kill the process id you kept. Never kill by process name, and never stop a server you did not start.
3. Leave `.wrangler/state`, `.dev.vars` and the browser's sign-in alone. Do not sign out.
4. Confirm that `RUN_DIR` still holds the evidence files.

Run Cleanup after a failed attempt too.

## Production

The production Worker is the URL in `BETTER_AUTH_URL` in `wrangler.jsonc`: `https://pi-durable-personal-agent.prohungnguyenminh.workers.dev`. Drive it only after the push to `main` has deployed. Check that the CI run for your commit is green first, with `gh run list --branch main --limit 1`.

- There is nothing to launch and nothing to stop.
- Doctor: `verify.sh doctor https://pi-durable-personal-agent.prohungnguyenminh.workers.dev`. If `curl` fails on a local TLS error, open `/health` in the browser and read the page. Do not hand the check to the owner.
- Sign-in: open the URL in the browser. If the heading "Agent" shows, the browser already holds the owner's session, so go on. If the sign-in page shows, enter `OWNER_EMAIL`, choose "Send code", and ask the owner for the 6-digit code from the email. That code is the one thing only the owner can supply. Never ask for, read or type any secret.
- The same handles and journeys apply.
- Production data is the owner's real memory. Write only one fact or one reminder that carries the run's `MARKER`, and delete it in the same run. Never edit Personal Info and never touch a fact, workstream or routine the run did not create.
- Telegram works only here. See [features/telegram-link.md](features/telegram-link.md).

## Helpers

`scripts/verify.sh` is executable and takes two commands:

```bash
.claude/skills/verify-personal-agent/scripts/verify.sh run-dir
.claude/skills/verify-personal-agent/scripts/verify.sh doctor [base-url]
```

## Last proved

2026-11-27, commit `7a57a4b`. Local: chat, Telegram link code and expiry, Personal Info draft, profile add and delete, vault add and delete, and the browser card with a real Kernel browser. Production: the browser card (watch, takeover with key presses, full screen, Stop on a waiting and on a running task, phone width), then cleanup.

Earlier, commit `c78812c`: [features/vault.md](features/vault.md) `vault-setup` and `vault-mask`, local and production.

The browser pane's `type` action inserts text without key events, so it does not reach a Kernel live view. Use `key` presses inside the view. A Durable Object can run the previous code after a deploy unless `code_update_strategy` is `immediate`. Check that a socket gets the frames the new code sends.

Not yet run by anyone following this skill: a sign-in from a signed-out browser, workstreams, reminders, and touch input in a takeover on a phone.
