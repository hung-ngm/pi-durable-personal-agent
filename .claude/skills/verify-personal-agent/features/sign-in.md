# Sign-in

Only the owner can sign in. They enter their email address, receive a 6-digit code, and enter it. Any other address gets the same "code is on its way" screen and no code.

## Sub-features

- `sign-in-code` signs the owner in with the emailed code.
- `sign-in-wrong-code` refuses a wrong code.
- `sign-in-not-owner` sends nothing to an address that is not the owner's. Better Auth still stores a hashed code for 5 minutes, so drive it locally only.
- `sign-in-gate` answers 401 without a session on every route except `/health`, the Telegram webhook (checked by its secret header), and the allowlisted auth routes. `/artifacts/*` is gated too. An auth path off the allowlist returns 404.

## How to get to it (user POV)

- Open the app's URL in a browser that holds no session.

## Driving it with the browser

Preconditions:

- The browser holds no session: the page shows "Sign in with your email. We send you a code." If it shows the heading "Agent", this journey cannot run in this browser. Do not sign the owner out to make it run. Use a browser tool with a clean profile, or report the journey as not run.
- `OWNER_EMAIL` read from `.dev.vars`.
- Local: the `serverId` of the server this run started, to read its log.

- **Gate.** Run `verify.sh doctor`. The `gate` line shows 401 for `/api/me` with no cookie.
- **Ask for a code.** Click the email input, type `OWNER_EMAIL`, and choose "Send code". The button is disabled while the input is empty. The text "If <address> is the owner's address, a 6-digit code is on its way." appears.
- **Read the code.** Local: search the server log for `sign-in code`, for example `preview_logs {serverId, search: "sign-in code"}`. The newest line reads `Subject: Your sign-in code is <6 digits>`. Local `wrangler dev` sends no email. Production: ask the owner for the code from the email.
- **Wrong code.** Type `000000` and choose "Sign in". The text "That code is wrong or expired." appears and the page stays on the code step. Skip this step if `000000` is the real code.
- **Right code.** Replace it with the real code and choose "Sign in". The heading "Agent" and the links "Chat" and "Memory" appear. `await fetch('/api/me').then(r => r.json())` in the page returns the owner's `email` and `telegramLinked`.
- **Not the owner.** In a clean browser, enter `someone@example.com` and choose "Send code". The same "code is on its way" text appears, and the local log shows no new `sign-in code` line.

## Gotchas

- A code lasts 5 minutes and allows 3 attempts. The wrong-code step uses one of them.
- The code input refuses anything except digits, and "Sign in" stays disabled until it holds 6.
- Each "Send code" prints a new log line. Read the newest one.
- The inputs are the textboxes "Email" and "Code". The code input is one hidden `input` under six slots, so type the digits after clicking the slots.
- Local sign-in fails when `BETTER_AUTH_URL` in `.dev.vars` is not `http://localhost:8787`.
- The app has no sign-out button. Do not clear the owner's cookies to create a signed-out state.
- Not driven yet. On 2026-11-25 a `POST` to the send route returned 200 and the local log printed the subject line with a code, which confirms the log format only.
