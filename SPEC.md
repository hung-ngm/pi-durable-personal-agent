# Personal agent spec

An open-source personal agent that one person deploys on their own Cloudflare account. The owner talks to it over Telegram or web chat. It remembers the owner, runs scheduled work, uses a real browser and a Linux sandbox, and asks before anything risky. Secrets never reach the model. The agent runtime is Pi Durable 1.6.0.

## Stack

Pin every version exactly.

- Package manager: [Bun](https://bun.com/docs).
- Agent runtime: `@earendil-works/pi-durable@1.6.0`. Storage written by 1.6 cannot roll back to 1.5.
- Platform: Cloudflare Workers with `nodejs_compat` and `wrangler@4.168.0`.
- App state: one SQLite-backed Durable Object per user, `UserAgent`.
- Auth: [`better-auth@1.7.28`](https://better-auth.com/docs) on D1.
- Models: Claude Opus 5.5 (`claude-opus-5-5`) through Cloudflare AI Gateway and Pi's `cloudflare-ai-gateway` provider. The gateway bills the owner's Anthropic key (BYOK).
- Messaging: a Telegram bot. Call the Bot API with `fetch`, not an SDK. Receive updates on a webhook.
- Email: the `send_email` binding `EMAIL`. It sends the sign-in code and nothing else.
- Browser: Kernel, through `@onkernel/sdk@0.154.0`. Do not bundle `@onkernel/browser-loop`. It needs Node and `sharp`.
- Sandbox: `@cloudflare/sandbox@1.0.3`.
- Files: a private R2 bucket.
- Web search: Exa.

## Features

### Chat

- The owner chats in a web app over a WebSocket, or in a private chat with a Telegram bot. Telegram images go to R2.
- Web chat opens on the newest messages. Scrolling up loads older ones, page by page, back to the first message, marked "Start of conversation". Loading a page never moves what the owner is reading.
- While the owner reads older messages, a new message or a streaming answer leaves the view still. A "New messages" pill appears. Tapping it scrolls to the bottom.
- A dropped connection resumes with only the entries it missed.
- The agent's answers render headings, bold, italic, lists, inline code, code blocks, links, and tables, in web chat and in Telegram. A half-written answer renders as it will once complete. The owner's own messages stay plain text.
- A reply can carry up to 4 images from a browser task. Telegram shows them as photos. Web chat shows them inline.
- The same message delivered twice creates one task.
- A new channel, such as Linq, is one implementation of the `Channel` interface.

### Sign-in

- The owner signs in with an email address and a one-time code, sent with `env.EMAIL.send()`.
- Only `OWNER_EMAIL` can sign up or receive a code.
- The owner links Telegram by sending the bot a one-time code that the web app shows.
- The owner links a Google account for Gmail, Calendar, and Contacts.

### Memory

- The agent writes memory without approval. It saves only reusable facts the owner states about themselves. It never saves third-party claims, secrets, or one-off preferences.
- Memory has three slots. Personal Info is 11 optional form fields. The profile is a list of stable facts and preferences. Workstreams are up to 100 revisioned records of ongoing work.
- A chat turn loads Personal Info, the profile, and an index of at most 8 active or waiting workstreams. Tools read or search the rest.
- A routine run loads Personal Info and the profile. It sees no workstreams and cannot change memory.
- The owner edits every slot on the Memory page.

### Scheduled work

- The owner asks for reminders and routines in plain language.
- A routine runs on time when nobody is chatting.
- A scheduled run can ask the owner a question and continue after the answer.
- A routine pauses after 10 failures in a row.
- After downtime, each routine follows its missed-run rule: skip, or run once.

### Approvals

- The agent asks before it sends an email, writes to the calendar, messages anyone but the owner, or lets the sandbox reach a new host.
- In the browser, the agent asks before a purchase, a message to another person, a destructive change, or another consequential action. A search or a sign-in needs no approval.
- A purchase request names the merchant, item, quantity, option, and total. An approval covers that total or a lower one. A higher total or a changed term needs a new request.
- Using a vault secret needs no tap. The owner approves a secret's origins once, when they add it. Each use writes an audit row.
- Saving an email draft needs no tap. It writes an audit row.
- The owner taps **Approve** or **Deny** in the web app or on the bot's Telegram message.
- An approval covers the exact action the owner saw. Changed arguments need a new request.
- A Telegram message too long to show every argument has no buttons. It links to the web card.
- An unanswered request expires after 30 minutes. A new message never cancels or changes it.
- A message sent while a request is pending in the same conversation waits until the decision or the expiry. The request says so.
- Every risky action writes an audit row before it runs.

### Vault

- The owner stores logins, cards, and notes in an encrypted vault. A login is a username and a password. A note is one secret string, such as an API key.
- Every secret has an allowlist of exact origins, such as `https://github.com`, set when it is added. A secret with an empty allowlist cannot be used.
- The model sees only handles such as `{{vault:github}}`. A tool lists each handle with its kind, label, account hint, and origins.
- A handle becomes its value in two places only: a browser autofill, and a request header leaving the sandbox. In both, the destination origin must be on the allowlist. A handle in any other tool argument stays plain text.
- Secret values are replaced with their handles in inbound messages, tool output, history, outgoing messages, approval requests, audit rows, and logs, when the text is written. Adding a secret does not clean older history.
- The agent never takes a secret as a chat message. It sends a setup request that names the kind, the handle, a label, and an origin.
- In web chat, a setup request is a form in the conversation, prefilled with the handle and the origin. The form sends the secret over HTTPS, outside the chat socket. The secret never reaches the model, the WebSocket, or stored history.
- In Telegram, a setup request is a link to the vault page with the same form.
- After a save, the conversation gets a message naming the handle and the origins, and the agent continues. The owner can dismiss a request instead.
- The owner can add or delete a secret but never read one back. To change a secret, delete it and add it again.

### Browser

- The agent does tasks on real websites in a Kernel browser.
- A browser worker does the browsing. The main agent gives it one bounded assignment with `run_browser` and gets back a status, a message, and up to 4 images. A later call with the same task id continues that worker with its browser and context.
- Only the worker has browser tools. The worker never messages the owner. It returns blockers to the main agent, which asks every question.
- The worker writes Playwright code first, uses actions on accessibility refs second, and uses mouse, keyboard, and screenshots last.
- The agent uses web search and page fetch before the browser, and never uses the browser for general search.
- Logins persist between tasks in one browser profile per user. Browsers are read-only on the profile by default, so tasks run in parallel. A sign-in uses the one browser that may save, deleted when the sign-in is done.
- In web chat, each browser task that is running or still holds an open browser is a card in the conversation. The card shows the live browser, and opens on its own when the browser opens or the task starts waiting. The owner can watch, go full screen, take over to click and type in it, hand back, and stop the task.
- The agent asks the owner to take over only for a CAPTCHA, 3-D Secure, a passkey, or a push approval, and only after one wait for Kernel's CAPTCHA solver. Never for typing a password. A missing login is a vault setup request. A one-time code is a question in chat.
- A message sent during a task waits until the task ends.
- The worker fills a vault secret into the form that holds the focused control. The server fills only when the origin of the frame that receives the secret is on its allowlist.
- Screenshots hide filled form fields and password fields. The worker's rules forbid reading a filled field.
- The worker can save an image of the viewport, the full page, an element, or a picture on the page. A picture downloads with the page's cookies. Images are private to the owner.

### Linux sandbox

- The agent runs commands, reads and writes files, and exposes ports in one sandbox per user.
- Files survive a sandbox stop and restart.
- Model keys and vault values never enter the sandbox. Sandbox code sends a handle in a request header. A response that repeats the value reaches the sandbox with the handle.

### Tools

- Web search and page fetch through Exa.
- Gmail read, draft, and send. Calendar read and write. Contacts read.
- Reminders, ask the owner, and send a message.

### Activity

- One page shows the audit log, pending approvals, routines, browser tasks with their results and visited sites, and sandbox sessions.

## Rules

- One `UserAgent` Durable Object owns all state for its user. D1 holds only the Better Auth tables and the Telegram link.
- Build the tool registry inside the Durable Object, never at module scope.
- A deploy resets every Durable Object onto the new code (`code_update_strategy: immediate`), so the Worker and the objects never run different versions.
- Drive long work with alarms and Pi wake-ups. Do not wait in memory.
- Use the incoming message id as the Pi `requestId`. For Telegram it is the `update_id`.
- Give every outgoing side effect an `api.memo` key. Write an intent row before the call.
- After a crash, mark an unfinished side effect `outcome_unknown`. Do not retry it. Tell the owner.
- Pi does not check who sends a signal. Check the owner's identity before every `harness.signal()` call.
- Gate approvals with Pi's `beforeTool` hook, a signal, and an approval row keyed on a hash of the tool name and arguments.
- Reject a Telegram webhook whose `X-Telegram-Bot-Api-Secret-Token` header is not `TELEGRAM_WEBHOOK_SECRET`.
- Answer only the linked owner's private chat. Drop every other Telegram update.
- Give browser tools only to the browser worker. Give it no tool that messages the owner, changes memory, or changes a routine.
- Check that a browser session belongs to the worker's task before every browser call.
- Never put a Kernel live view URL in model input or in a chat socket frame. The web app mints it for the signed-in owner when a card opens its view.
- The web app uses no React effect hooks. Server data comes from stores read with `useSyncExternalStore`, DOM listeners live in ref callbacks, and actions run in event handlers. `scripts/guard.ts` enforces it.
- No HTML from the model reaches the web page. Markdown becomes a tree of the supported subset, and React renders the tree. A link renders only for an `http` or `https` URL or `/artifacts/<id>`. An image renders only for `/artifacts/<id>`. `scripts/guard.ts` refuses `dangerouslySetInnerHTML` and `innerHTML` in `web/src`.
- `shared/` holds code that runs in both the Worker and the browser. It imports nothing from `src/`, `web/`, or `test/`.
- Telegram replies use HTML parse mode. No chunk splits a tag. A chunk Telegram refuses with a 400 is sent once more as plain text.
- Never store or log a Telegram file download URL. It holds the bot token.
- Keep to Telegram's limits: one message per second per chat, 20 per minute in a group, about 30 per second in total. Each channel states its limits in its `Channel` metadata. After a 429, wait for `retry_after` with an alarm.

## Out of scope

Linq and iMessage until access exists, Link checkout, address and contact vault items, password import from a browser, logins that use only a one-time code, Telegram groups and channels, payments and wallets, voice, a mobile app, Slack, and more than one user per deploy.

## Done means

Tests run on Workers with `@cloudflare/vitest-plugin` and check behavior, not internals. [docs/plan.md](docs/plan.md) has the build order.

- A duplicate Telegram update creates one task. A wrong or missing secret header is rejected.
- Web chat pages back past the watch window to the first entry. A request for older entries without the owner's session is refused. A reconnect receives only the entries it missed.
- Markdown with an HTML or `javascript:` payload renders as inert text. An unclosed code block renders as code while it streams.
- A Telegram update from anyone but the linked owner is dropped.
- A risky tool pauses. The Durable Object is evicted. An approval resumes the tool, which runs once with the original arguments.
- A denied or expired request blocks the tool and writes an audit row.
- A message sent while a request is pending leaves it pending and gets its reply after the decision.
- A signal from anyone but the owner is refused.
- A vault secret never appears in model input, history, fixed tool output, screenshots, or the sandbox. Output of worker-written code is masked for the value and its common encodings.
- The main agent has `run_browser` and no other browser tool. The worker has no tool that messages the owner.
- A second `run_browser` call with the same task id continues the same worker.
- The worker's approval request pauses the task across an eviction, and an approval resumes it.
- A ref missing from the page's current snapshot is refused with a request to snapshot again.
- A login fill on a read-only browser is refused. A second saving browser is refused.
- The chat socket lists a finished task that still holds an open browser. **Stop** closes that browser. No socket frame holds a live view URL.
- An image in a reply reaches Telegram as a photo. The image route rejects a request without the owner's session.
- Autofill refuses a frame whose origin is not on the allowlist. A handle in any other tool argument arrives as plain text.
- No route and no tool returns a stored secret value.
- After a save from the web chat form, the value appears nowhere in model input, history, WebSocket frames, audit rows, or logs. The next turn sees the handle.
- A setup request from Telegram produces a link and no form in web chat.
- The route that adds a secret rejects a request without the owner's session.
- A routine fires after eviction and follows its missed-run rule.
- A crash during a send gives `outcome_unknown` with no retry.
- A sandbox file survives a stop and restart.
- In production, the owner signs in with an email code, chats, approves one email to themselves over Telegram, runs one browser task and takes it over from its chat card, and runs one sandbox command.

## Configuration

- Secrets: `KERNEL_API_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `BETTER_AUTH_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `VAULT_MASTER_KEY`, `CF_AIG_TOKEN`, `EXA_API_KEY`.
- Variables: `BETTER_AUTH_URL`, `AI_GATEWAY_ACCOUNT_ID`, `AI_GATEWAY_ID`, `MODEL`, `BROWSER_MODEL`, `OWNER_EMAIL`, `EMAIL_FROM`.
- `BROWSER_MODEL` is the worker's model. Empty means `MODEL`.
- `AI_GATEWAY_ID` is `default`. AI Gateway creates it on the first authenticated request.
- Deploy: GitHub Actions secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
- Bindings: the `USER_AGENT` Durable Object with a SQLite migration, the `Sandbox` Durable Object with its container image, D1 `DB`, R2 `FILES`, the `send_email` binding `EMAIL`, and a cron trigger at `*/5 * * * *`.
- `TELEGRAM_WEBHOOK_SECRET` is the Bot API `secret_token`: 1 to 256 characters from `A-Z`, `a-z`, `0-9`, `_`, and `-`.
- `EMAIL_FROM` must be on a sending domain onboarded to Email Service, whose zone uses Cloudflare DNS.
- On the Workers Free plan, Email Service sends only to verified addresses, so `OWNER_EMAIL` must be one.
