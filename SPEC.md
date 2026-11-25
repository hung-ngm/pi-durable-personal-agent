# Personal agent spec

An open-source personal agent that one person deploys on their own Cloudflare account. It matches OpenInstinct's features, with a Telegram bot in place of iMessage, and adds a Linux sandbox. The agent runtime is Pi Durable 1.6.0.

## Goal

The user texts the agent over Telegram or web chat. The agent remembers the user, runs scheduled work, uses a real browser and a Linux sandbox, and asks before it does anything risky. Secrets never reach the model.

## Before you write code

These steps were done once, before S0. Repeat them to rebuild the reference set.

1. Create `pi-durable-personal-agent` as a private GitHub repository.
2. Install the agent skills from the repository root: [pstack](https://github.com/cursor/plugins/tree/main/pstack) with its [Claude Code adapter](https://github.com/cursor/plugins/tree/main/harness/pstack/claude-code), [Matt Pocock's skills](https://github.com/mattpocock/skills), and [Cloudflare's skills](https://github.com/cloudflare/skills).
3. Add `refs/` to `.gitignore`. The `refs/` folder holds the reference codebases and docs. Never commit anything under `refs/`.
4. Clone the reference repositories into `refs/`:
   - `https://github.com/Merit-Systems/OpenInstinct`, the feature reference. Port its behavior, not its Vercel APIs.
   - `https://github.com/earendil-works/pi-durable-cloudflare`, the base structure for the Durable Object and alarms.
   - The pi-durable source repository. Find it in the `repository` field of `npm view @earendil-works/pi-durable@1.6.0`. Read every file in `packages/durable/test/examples/`.
   - `https://github.com/CopilotKit/openfuse`, the approval queue design.
   - `https://github.com/CopilotKit/OpenBot`, the approval and audit data model in `api/openapi/approvals.yaml`.
   - `https://github.com/Crokily/pi-durable-bot`, secret masking in `src/core/secrets.ts`.
   - `https://github.com/smixs/pi-durable-telegram`, inbound dedupe in `src/channel/intake.ts`.
   - `https://github.com/cloudflare/agents`, the Pi harness example.
5. Save the docs you need as Markdown in `refs/docs/`:
   - Cloudflare: start from `https://developers.cloudflare.com/llms.txt`, and get the pages for Durable Objects, the Sandbox SDK, AI Gateway, R2, D1, and Cron Triggers.
   - Cloudflare Pi harness: `https://developers.cloudflare.com/agents/harnesses/pi/`.
   - Cloudflare Email Service: start from `https://developers.cloudflare.com/email-service/llms.txt`, and get the pages for the Workers API, send bindings, destination addresses, limits, and local testing.
   - Kernel: start from `https://www.kernel.sh/docs`, and get the pages for profiles, live view, standby, and CDP.
   - Telegram Bot API: from `https://core.telegram.org/bots/api`, get `setWebhook`, `Update`, `sendMessage`, `getFile`, and `CallbackQuery`. Get the sending limits from `https://core.telegram.org/bots/faq`.
   - Better Auth: start from `https://www.better-auth.com/docs`, and get the pages for Cloudflare, D1, email OTP, and Google.
6. Write `refs/NOTES.md` with the patterns you will reuse. Give each pattern a file path.

## Stack

Pin every version exactly.

- Package manager: [Bun](https://bun.com/docs).
- Agent runtime: `@earendil-works/pi-durable@1.6.0`. Storage written by 1.6 cannot roll back to 1.5.
- Platform: Cloudflare Workers with `nodejs_compat`, and `wrangler@4.168.0`.
- App state: one SQLite-backed Durable Object per user, named `UserAgent`.
- Auth: [`better-auth@1.7.28`](https://better-auth.com/docs) on D1.
- Models: Cloudflare AI Gateway, through Pi's `cloudflare-ai-gateway` provider.
- Messaging: a Telegram bot. Call the Bot API with `fetch`, with no SDK. Receive updates on a webhook.
- Email: the Cloudflare Email Service `send_email` binding, named `EMAIL`. It sends the sign-in code and nothing else.
- Browser: Kernel, through `@onkernel/sdk@0.154.0`. Do not bundle `@onkernel/browser-loop`, because it needs Node and `sharp`.
- Sandbox: `@cloudflare/sandbox@1.0.3`.
- Files: a private R2 bucket.
- Web search: Exa.

## Features

### Chat

- The user chats in a web app over a WebSocket.
- The user texts the agent in a private chat with a Telegram bot. Images go to R2.
- The same message delivered twice creates one task.
- Each channel implements one small `Channel` interface: verify and normalize an inbound request, send an outbound message, and state its sending limits. Telegram is the first implementation. Linq can be added later behind the same interface.

### Sign-in

- The user signs in with an email address and a one-time code. The Worker sends the code with `env.EMAIL.send()`.
- Only `OWNER_EMAIL` can sign up or receive a code.
- The user links a Telegram account. The web app shows a one-time code, and the user sends that code to the bot.
- The user links a Google account for Gmail, Calendar, and Contacts.

### Memory

- The agent keeps a profile of the user and loads it on every turn.
- The agent keeps up to 100 workstreams, which are notes about ongoing efforts.
- The agent proposes memory changes. The user accepts or rejects each one.

### Scheduled work

- The user asks for reminders and routines in plain language.
- A routine runs on time even when nobody is chatting.
- A scheduled run can stop and ask the user a question, then continue after the answer.
- A routine pauses after 10 failures in a row.
- After downtime, each routine follows its missed-run rule. The rule is either skip or run once.

### Approvals

- The agent asks before it sends an email, writes to the calendar, messages anyone except the user, uses a vault secret, submits a form or a purchase in the browser, or lets the sandbox reach a new host.
- The user taps **Approve** or **Deny** in the web app or on the bot's Telegram message.
- An approval covers the exact action the user saw. If the arguments change, the agent must ask again.
- An unanswered request expires after 30 minutes.
- Every risky action writes an audit row before it runs.

### Vault

- The user stores logins, cards, and notes in an encrypted vault.
- The model sees only handles such as `{{vault:github}}`, never the values.
- Secret values are removed from tool output, history, and logs.
- The user can add or delete a secret but can never read one back in the UI.

### Browser

- The agent does tasks on real websites in a Kernel browser.
- Logins persist between tasks in a browser profile for each user.
- The user can open a live view and take over.
- The server fills vault secrets into a page only when the page origin is on that secret's allowlist.
- Screenshots sent to the model have secret fields masked.

### Linux sandbox

- The agent runs commands, reads files, writes files, and exposes ports in a sandbox for each user.
- Files survive a sandbox stop and restart.
- Model keys never enter the sandbox.

### Tools

- Web search and page fetch through Exa.
- Gmail read, draft, and send.
- Calendar read and write.
- Contacts read.
- Reminders, ask the user, and send a message.

### Activity

- The user sees the audit log, pending approvals, routines, browser sessions, and sandbox sessions on one page.

## Rules

- One `UserAgent` Durable Object owns all state for its user. D1 holds only the Better Auth tables and the Telegram account link.
- Build the tool registry inside the Durable Object, never at module scope.
- Drive long work with alarms and Pi wake-ups. Do not wait in memory.
- Use the incoming message id as the Pi `requestId`. For Telegram, that id is the `update_id`.
- Give every outgoing side effect an `api.memo` key. Write an intent row before the call.
- After a crash, mark an unfinished side effect `outcome_unknown`. Do not retry it. Tell the user.
- Pi does not check who sends a signal. Check the user's identity before every `harness.signal()` call.
- Do the approval gate with Pi's `beforeTool` hook, a signal, and an approval row keyed on a hash of the tool name and the arguments.
- Reject a Telegram webhook request whose `X-Telegram-Bot-Api-Secret-Token` header does not equal `TELEGRAM_WEBHOOK_SECRET`.
- Answer only the linked user's private chat. Drop every other Telegram update.
- Never store or log a Telegram file download URL. It contains the bot token.
- Keep to Telegram's sending limits: one message per second in one chat, 20 messages per minute in a group, and about 30 messages per second in total. Each channel states its limits in its `Channel` metadata. After a 429, wait for `retry_after` with an alarm.

## Out of scope

Linq and iMessage until access exists, Telegram groups and channels, payments and wallets, voice, a mobile app, Slack, and more than one user per deploy.

## Build order

Use trunk-based development. Commit each step as small commits and push them directly to `main`. Do not open branches or PRs.

Each step ends in this order:

1. The step's tests pass.
2. The commits are pushed to `main`.
3. The step is deployed to production at once.
4. The step is verified against the production URL.

The next step starts only after the production check passes. If the check fails, fix it or roll back before any other work.

1. Test that a Durable Object can open a CDP connection to a Kernel browser and read a page title. Test that a Durable Object tool call runs `echo ok` in the sandbox. If either test fails, stop and report.
2. Build the Durable Object, Pi, AI Gateway, and web chat.
3. Add sign-in and the Telegram channel.
4. Add memory and scheduled work.
5. Add approvals and the audit log.
6. Add the vault.
7. Add the Google tools.
8. Add the browser.
9. Add the sandbox.
10. Add the activity page, the README, and a deploy button.

## Done means

Tests run on Workers with `@cloudflare/vitest-plugin`. They check behavior, not internals.

- A duplicate Telegram update creates one task. A request with a missing or wrong `X-Telegram-Bot-Api-Secret-Token` header is rejected.
- A Telegram update from anyone except the linked user is dropped.
- A risky tool pauses. The Durable Object is evicted. An approval resumes the tool, and the tool runs once with the original arguments.
- A denied or expired request blocks the tool and writes an audit row.
- A signal from anyone except the user is refused.
- A vault secret never appears in model input, history, tool output, screenshots, or the sandbox.
- Autofill refuses a page whose origin is not on the allowlist.
- A routine fires after eviction and follows its missed-run rule.
- A crash during a send gives `outcome_unknown` with no retry.
- A sandbox file survives a stop and restart.
- In production, you sign in with an email code, chat, approve one email to yourself over Telegram, run one browser task, and run one sandbox command.

End each step with a handoff in its last commit message. The handoff says what changed, how you verified it in production, and what comes next.

## Configuration

- Secrets: `KERNEL_API_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `BETTER_AUTH_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `VAULT_MASTER_KEY`, `CF_AIG_TOKEN`, and `EXA_API_KEY`.
- Variables: `BETTER_AUTH_URL`, `AI_GATEWAY_ACCOUNT_ID`, `AI_GATEWAY_ID`, `MODEL`, `OWNER_EMAIL`, and `EMAIL_FROM`.
- Deploy: GitHub Actions secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
- Bindings: the `USER_AGENT` Durable Object with a SQLite migration, the `Sandbox` Durable Object with its container image, D1 `DB`, R2 `FILES`, a `send_email` binding named `EMAIL`, and a cron trigger at `*/5 * * * *`.
- `TELEGRAM_WEBHOOK_SECRET` is the Bot API `secret_token`. It is 1 to 256 characters from `A-Z`, `a-z`, `0-9`, `_`, and `-`.
- `EMAIL_FROM` must be an address on a sending domain that is onboarded to Email Service. The domain's zone must use Cloudflare DNS.
- On the Workers Free plan, Email Service sends only to verified destination addresses, so `OWNER_EMAIL` must be one. On the Workers Paid plan it can send to any address.
- You can restrict the `EMAIL` binding with `allowed_sender_addresses` and `allowed_destination_addresses`.
- In `wrangler dev`, the `EMAIL` binding does not send. It logs each email to the console, so the sign-in code is readable there.
