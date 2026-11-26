# Personal agent spec

An open-source personal agent that one person deploys on their own Cloudflare account. It has OpenInstinct's features, with a Telegram bot in place of iMessage, plus a Linux sandbox. The agent runtime is Pi Durable 1.6.0.

## Goal

The user texts the agent over Telegram or web chat. The agent remembers the user, runs scheduled work, uses a real browser and a Linux sandbox, and asks before it does anything risky. Secrets never reach the model.

## Reference set

`refs/` (gitignored) holds the reference repositories and docs, and `refs/NOTES.md` lists the patterns reused from them. OpenInstinct (`Merit-Systems/OpenInstinct`) is the feature reference. Port its behavior, not its Vercel APIs.

## Stack

Pin every version exactly.

- Package manager: [Bun](https://bun.com/docs).
- Agent runtime: `@earendil-works/pi-durable@1.6.0`. Storage written by 1.6 cannot roll back to 1.5.
- Platform: Cloudflare Workers with `nodejs_compat` and `wrangler@4.168.0`.
- App state: one SQLite-backed Durable Object per user, named `UserAgent`.
- Auth: [`better-auth@1.7.28`](https://better-auth.com/docs) on D1.
- Models: Claude Opus 5.5 (`claude-opus-5-5`) through Cloudflare AI Gateway and Pi's `cloudflare-ai-gateway` provider. The gateway bills the owner's Anthropic key, stored on the gateway (BYOK).
- Messaging: a Telegram bot. Call the Bot API with `fetch` instead of an SDK. Receive updates on a webhook.
- Email: the Cloudflare Email Service `send_email` binding, named `EMAIL`. It sends the sign-in code and nothing else.
- Browser: Kernel, through `@onkernel/sdk@0.154.0`. Do not bundle `@onkernel/browser-loop`, because it needs Node and `sharp`.
- Sandbox: `@cloudflare/sandbox@1.0.3`.
- Files: a private R2 bucket.
- Web search: Exa.

## Features

### Chat

- The user chats in a web app over a WebSocket.
- The user texts the agent in a private chat with a Telegram bot. Images go to R2.
- A reply can carry up to 4 images from a browser task. Telegram shows them as photos, and web chat shows them inline.
- The same message delivered twice creates one task.
- A new channel, such as Linq, is one implementation of the `Channel` interface.

### Sign-in

- The user signs in with an email address and a one-time code. The Worker sends the code with `env.EMAIL.send()`.
- Only `OWNER_EMAIL` can sign up or receive a code.
- The user links a Telegram account. The web app shows a one-time code, and the user sends that code to the bot.
- The user links a Google account for Gmail, Calendar, and Contacts.

### Memory

- The agent writes memory directly, with no approval step. It saves only reusable facts that the user states about themselves. It never saves third-party claims, secrets, or one-off preferences.
- Memory has three slots. Personal Info is 11 optional form fields. The profile is a list of stable facts and preferences. Workstreams are up to 100 revisioned records of ongoing work.
- A chat turn loads Personal Info, the profile, and an index of at most 8 active or waiting workstreams. The agent reads or searches the rest with tools.
- A routine run loads Personal Info and the profile. It sees no workstreams and cannot change memory.
- The user can edit every slot on the Memory page.

### Scheduled work

- The user asks for reminders and routines in plain language.
- A routine runs on time even when nobody is chatting.
- A scheduled run can stop and ask the user a question, then continue after the answer.
- A routine pauses after 10 failures in a row.
- After downtime, each routine follows its missed-run rule. The rule is either skip or run once.

### Approvals

- The agent asks before it sends an email, writes to the calendar, messages anyone except the user, or lets the sandbox reach a new host.
- In the browser, the agent asks before a purchase, a message to another person, a destructive change, or another consequential action. It does not ask before a routine step such as a search or a sign-in.
- A purchase request names the merchant, item, quantity, option, and total. An approval covers that total or a lower one. A higher total or a changed term needs a new request.
- Using a vault secret needs no tap. The owner approves a secret's origins once, in the web app, when they add it. Each use writes an audit row.
- The user taps **Approve** or **Deny** in the web app or on the bot's Telegram message.
- An approval covers the exact action the user saw. If the arguments change, the agent must ask again.
- A Telegram message too long to show every argument has no buttons. It links to the web app, where the user reads the whole request and decides.
- Saving an email draft needs no tap. It writes an audit row.
- An unanswered request expires after 30 minutes.
- A pending request stays until the user decides it or it expires. A new message never cancels it or changes it.
- A message sent while a request is pending in the same conversation waits. The agent reads the message after the decision or the expiry. The request tells the user that new messages wait.
- Every risky action writes an audit row before it runs.

### Vault

- The user stores logins, cards, and notes in an encrypted vault. A login is a username and a password. A note is one secret string, such as an API key.
- Every secret has an allowlist of exact origins, such as `https://github.com`. The owner sets it when they add the secret. A secret with an empty allowlist cannot be used.
- The model sees only handles such as `{{vault:github}}`, never the values. A tool lists each handle with its kind, label, account hint, and origins.
- A handle turns into its value in two places only: a browser autofill, and a request header leaving the sandbox. In both, the destination origin must be on the secret's allowlist. A handle in any other tool argument stays plain text.
- Secret values are replaced with their handles in inbound messages, tool output, history, outgoing messages, approval requests, audit rows, and logs. The replacement runs when the text is written. Adding a secret does not clean older history.
- The agent never takes a secret as a chat message. It asks for one with a setup request that names the kind, the handle, a label, and an origin, and holds no secret.
- In web chat, a setup request shows a form in the conversation, with the handle and the origin filled in. The owner can change both. The form sends the secret to the server over HTTPS, outside the chat connection. The secret never reaches the model, the WebSocket, or stored history.
- In Telegram, a setup request is a link to the vault page with the same form.
- After a save, the conversation gets a message that names the handle and the origins, and the agent continues. The owner can dismiss a request instead.
- The user can add or delete a secret but can never read one back in the UI. To change a secret, delete it and add it again.

### Browser

The browser works as OpenInstinct's does.

- The agent does tasks on real websites in a Kernel browser.
- A browser worker does the browsing. The main agent gives it one bounded assignment with `run_browser` and gets back a status, a message, and up to 4 images. A later call with the same task id continues that worker with its browser and its context.
- Only the worker has browser tools. The worker never messages the user. It returns blockers to the main agent, which owns every question to the user.
- The worker writes Playwright code for a page first. It uses actions on accessibility refs second, and mouse, keyboard, and screenshots last.
- The agent uses web search and page fetch before the browser, and never uses the browser for general search.
- Logins persist between tasks in a browser profile for each user. Browsers are read-only on the profile by default, so tasks run in parallel. A sign-in uses the one browser that may save, and that browser is deleted when the sign-in is done.
- The user can open a live view and take over. The agent offers it only for a CAPTCHA, 3-D Secure, a passkey, or a push approval, and only after one wait for Kernel's CAPTCHA solver. It never offers it for typing a password. A missing login is a vault setup request, and a one-time code is a question in chat.
- The user can stop a running browser task in the web app. A message sent during a task waits until the task ends.
- The worker fills a vault secret into the form that holds the focused control. The server fills only when the origin of the frame that receives the secret is on that secret's allowlist.
- Screenshots have the fields of a filled form and password fields hidden. The worker's rules forbid reading a filled field.
- The worker can save an image of a page, an element, or a picture on the page. Images are private to the user.

### Linux sandbox

- The agent runs commands, reads files, writes files, and exposes ports in a sandbox for each user.
- Files survive a sandbox stop and restart.
- Model keys never enter the sandbox.
- Vault values never enter the sandbox. Sandbox code sends a handle in a request header. If the response to that request repeats the value, the value is replaced with the handle before the sandbox sees it.

### Tools

- Web search and page fetch through Exa.
- Gmail read, draft, and send.
- Calendar read and write.
- Contacts read.
- Reminders, ask the user, and send a message.

### Activity

- The user sees the audit log, pending approvals, routines, browser tasks with their results and visited sites, and sandbox sessions on one page.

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
- Give browser tools only to the browser worker. Give the worker no tool that messages the user, changes memory, or changes a routine.
- Check that a browser session belongs to the worker's task before every browser call.
- Never put a Kernel live view URL in model input. The web app creates it for the signed-in user.
- Never store or log a Telegram file download URL. It contains the bot token.
- Keep to Telegram's sending limits: one message per second in one chat, 20 messages per minute in a group, and about 30 messages per second in total. Each channel states its limits in its `Channel` metadata. After a 429, wait for `retry_after` with an alarm.

## Out of scope

Linq and iMessage until access exists, Link checkout, address and contact vault items, password import from a browser, logins that use only a one-time code, Telegram groups and channels, payments and wallets, voice, a mobile app, Slack, and more than one user per deploy.

## Done means

Tests run on Workers with `@cloudflare/vitest-plugin`. They check behavior, not internals. [docs/plan.md](docs/plan.md) has the build order and the delivery rules.

- A duplicate Telegram update creates one task. A request with a missing or wrong `X-Telegram-Bot-Api-Secret-Token` header is rejected.
- A Telegram update from anyone except the linked user is dropped.
- A risky tool pauses. The Durable Object is evicted. An approval resumes the tool, and the tool runs once with the original arguments.
- A denied or expired request blocks the tool and writes an audit row.
- A message sent while a request is pending leaves the request pending and gets its reply after the decision.
- A signal from anyone except the user is refused.
- A vault secret never appears in model input, history, the output of a fixed tool, screenshots, or the sandbox. Code that the browser worker writes can read a page, so its output is masked for the value and its common encodings.
- The main agent has `run_browser` and no other browser tool. The worker has no tool that messages the user.
- A second `run_browser` call with the same task id continues the same worker.
- The worker's approval request pauses the task. The Durable Object is evicted. An approval resumes the task.
- A login fill on a read-only browser is refused. A second saving browser is refused.
- An image reference in a reply reaches Telegram as a photo. The image route rejects a request without the owner's session.
- Autofill refuses a frame whose origin is not on the allowlist. A handle in any other tool argument reaches its destination as plain text.
- No route and no tool returns a stored secret value.
- After the owner saves a secret from the form in web chat, the value appears nowhere in model input, history, WebSocket frames, audit rows, or logs. The model's next turn sees the handle.
- A setup request from a Telegram message produces a link and no form in web chat.
- The route that adds a secret rejects a request without the owner's session.
- A routine fires after eviction and follows its missed-run rule.
- A crash during a send gives `outcome_unknown` with no retry.
- A sandbox file survives a stop and restart.
- In production, you sign in with an email code, chat, approve one email to yourself over Telegram, run one browser task, and run one sandbox command.

## Configuration

- Secrets: `KERNEL_API_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `BETTER_AUTH_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `VAULT_MASTER_KEY`, `CF_AIG_TOKEN`, and `EXA_API_KEY`.
- Variables: `BETTER_AUTH_URL`, `AI_GATEWAY_ACCOUNT_ID`, `AI_GATEWAY_ID`, `MODEL`, `BROWSER_MODEL`, `OWNER_EMAIL`, and `EMAIL_FROM`.
- `BROWSER_MODEL` is the browser worker's model. It defaults to `MODEL`.
- `AI_GATEWAY_ID` is `default`. AI Gateway creates that gateway on the first authenticated request.
- Deploy: GitHub Actions secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
- Bindings: the `USER_AGENT` Durable Object with a SQLite migration, the `Sandbox` Durable Object with its container image, D1 `DB`, R2 `FILES`, a `send_email` binding named `EMAIL`, and a cron trigger at `*/5 * * * *`.
- `TELEGRAM_WEBHOOK_SECRET` is the Bot API `secret_token`. It is 1 to 256 characters from `A-Z`, `a-z`, `0-9`, `_`, and `-`.
- `EMAIL_FROM` must be an address on a sending domain that is onboarded to Email Service. The domain's zone must use Cloudflare DNS.
- On the Workers Free plan, Email Service sends only to verified destination addresses, so `OWNER_EMAIL` must be one. On the Workers Paid plan it can send to any address.
