# Personal agent spec

An open-source personal agent that one person deploys on their own Cloudflare account. The owner talks to it over Telegram or web chat. It remembers the owner, runs scheduled work, uses a real browser and a Linux sandbox, and asks before anything risky. Secrets never reach the model.

## Stack

- Runtime: Pi Durable on Cloudflare Workers, with one Durable Object per user.
- Auth: Better Auth on D1, with an emailed one-time code.
- Model: Claude Sonnet 5.5 through Cloudflare AI Gateway, billed to the owner's Anthropic key.
- Channels: a Telegram bot, and a React web app built on shadcn/ui.
- Tools: Kernel browsers, the Cloudflare sandbox, Exa search, Gmail, Calendar, Contacts, and R2.

## Features

- **Chat.** The owner chats on the web or in Telegram. Answers render Markdown in both. A message delivered twice creates one task.
- **Sign-in.** Only `OWNER_EMAIL` can sign in, with at most three codes a minute. The owner links Telegram and Google from the web app.
- **Memory.** The agent saves reusable facts that the owner states about themselves. It never saves third-party claims, secrets, or one-off preferences. The owner edits memory on the Memory page. A routine run cannot change memory.
- **Scheduled work.** The owner asks for reminders and routines in plain language. A routine runs with nobody chatting. A run fails when it cannot answer, its reply does not reach the owner, it is aborted, or it is still running after 6 hours. A routine pauses after 10 failures in a row, and the owner can ask to resume it.
- **Approvals.** The agent asks before it sends an email, writes to the calendar, messages anyone but the owner, lets the sandbox reach a new host, or takes a consequential browser action. The owner approves or denies on the web or in Telegram. An approval covers only the action shown and expires after 30 minutes. Every risky action is audited before it runs.
- **Vault.** The owner stores logins, cards, and notes. Each secret works only for its own exact origins. The model sees only handles, such as `{{vault:github}}`. A handle becomes its value only in a browser autofill or a sandbox request header. The owner can add or delete a secret but never read one back.
- **Browser.** A browser worker does web tasks in Kernel browsers, with one saved login profile per user. The owner can watch, take over, hand back, and stop each task from web chat.
- **Linux sandbox.** One sandbox per user runs commands, keeps its files across restarts, and exposes ports. Model keys and vault values never enter it.
- **Activity.** One page shows the audit log, pending approvals, routines, browser tasks, and sandbox sessions.

## Rules

- One `UserAgent` owns all state for its user. D1 holds only auth and the Telegram link.
- The agent never retries a side effect that a crash interrupted. It tells the owner instead.
- The agent accepts Telegram updates only from the linked owner's private chat.
- Telegram file URLs are never stored or logged. Kernel live view URLs never reach the model or the chat socket.
- No model HTML reaches the web page.
- Every push to `main` passes the full check suite before it deploys.

## Out of scope

Linq, iMessage, Telegram groups, payments, voice, a mobile app, Slack, and more than one user per deploy.

## Done means

- A vault secret never appears in the sandbox, even when a response repeats it.
- A sandbox file survives a stop and restart.
- In production, the owner signs in, chats, approves one email over Telegram, runs and takes over one browser task, and runs one sandbox command.
