# Personal agent spec

An open-source personal agent that one person deploys on their own Cloudflare account. The owner talks to it over Telegram or web chat. It remembers the owner, runs scheduled work, uses a real browser and a Linux sandbox, and asks before anything risky. Secrets never reach the model.

`package.json` pins every version. [README.md](README.md) covers setup, secrets, and bindings.

## Stack

- Runtime: Pi Durable on Cloudflare Workers, with one SQLite-backed Durable Object, `UserAgent`, per user. Bun is the package manager.
- Auth: Better Auth on D1, with an emailed one-time code.
- Model: Claude Sonnet 5.5 through Cloudflare AI Gateway, billed to the owner's Anthropic key.
- Channels: a Telegram bot on a webhook, and a React web app served from the Worker's static assets, built on Tailwind CSS 4 and shadcn/ui.
- Tools: Kernel browsers, the Cloudflare sandbox, Exa search, Gmail, Calendar, Contacts, and a private R2 bucket.

## Features

- **Chat.** The owner chats on the web or in a private Telegram chat. Web chat loads older messages as the owner scrolls up, and keeps the view still while new ones arrive. Answers render Markdown in both places. A message delivered twice creates one task.
- **Sign-in.** Only `OWNER_EMAIL` can sign in. One client gets at most three codes a minute, counted in D1 so every Worker isolate shares the limit. The owner links Telegram with a code that the web app shows, and links Google on the Settings page.
- **Memory.** The agent saves reusable facts that the owner states about themselves, without asking. It never saves third-party claims, secrets, or one-off preferences. Memory holds Personal Info, a profile of facts, and up to 100 workstreams. The owner edits all of it on the Memory page. A routine run reads memory but cannot change it.
- **Scheduled work.** The owner asks for reminders and routines in plain language. A routine runs on time with nobody chatting, and it can ask the owner a question. It pauses after 10 failures in a row.
- **Approvals.** The agent asks before it sends an email, writes to the calendar, messages anyone but the owner, or lets the sandbox reach a new host. It also asks before a consequential browser action, such as a purchase. The owner taps **Approve** or **Deny** on the web or in Telegram. An approval covers the exact action shown, and a request expires after 30 minutes. Every risky action writes an audit row before it runs.
- **Vault.** The owner stores logins, cards, and notes. Each secret has an allowlist of exact origins. The model sees only handles, such as `{{vault:github}}`. A handle becomes its value only in a browser autofill or a sandbox request header, and only for an allowlisted origin. Every stored or sent text has values replaced by their handles. The agent asks for a secret with a setup form, never in chat. The owner can add or delete a secret but never read one back.
- **Browser.** A browser worker does web tasks for the main agent in Kernel browsers. Logins persist in one profile per user. Only the worker has browser tools, and it never messages the owner. In web chat, each task is a card where the owner can watch, take over, hand back, and stop. The agent asks for a takeover only for a CAPTCHA, 3-D Secure, a passkey, or a push approval.
- **Linux sandbox.** One sandbox per user runs commands, reads and writes files, and exposes ports. Files survive a stop and restart. Model keys and vault values never enter it.
- **Activity.** One page shows the audit log, pending approvals, routines, browser tasks, and sandbox sessions.

## Rules

- One `UserAgent` owns all state for its user. D1 holds only the Better Auth tables and the Telegram link.
- A deploy resets every Durable Object onto the new code.
- Long work runs on alarms and Pi wake-ups, never in memory.
- Every outgoing side effect has an `api.memo` key and an intent row written before the call. After a crash, the agent marks an unfinished side effect `outcome_unknown`, does not retry it, and tells the owner.
- Check the owner's identity before every `harness.signal()` call.
- Accept a Telegram update only with the webhook secret and only from the linked owner's private chat. Never store or log a Telegram file URL, because it holds the bot token.
- Never put a Kernel live view URL in model input or in a chat socket frame.
- No model HTML reaches the web page. Markdown becomes a tree that React renders, and links and images pass an allowlist.
- Code in `web/src` uses no React effect hooks. Outside `components/ui`, it renders no raw `button`, `input`, `select`, `textarea`, or `table`. `shared/` imports nothing from `src/`, `web/`, or `test/`. `scripts/guard.ts` enforces these rules.
- CI runs typecheck, lint, guard, build, and the full test suite on every push, and every push to `main` runs them all before it deploys. Tests are sharded by measured duration, never selected by changed files.

## Out of scope

Linq, iMessage, Telegram groups, payments, voice, a mobile app, Slack, and more than one user per deploy.

## Done means

The tests in `test/` cover every proven item. These items are left:

- A vault secret never appears in the sandbox. A response that repeats it reaches the sandbox as the handle.
- A sandbox file survives a stop and restart.
- In production, the owner signs in, chats, approves one email over Telegram, runs and takes over one browser task, and runs one sandbox command.
