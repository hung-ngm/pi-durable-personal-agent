# pi-durable-personal-agent

A personal agent that one person deploys on their own Cloudflare account. You chat with it on the web or in Telegram. It remembers you, runs reminders and routines on a schedule, and works in a real browser and a Linux sandbox. It asks before it does anything risky, and secret values never reach the model.

The agent runs on [Pi Durable](https://www.npmjs.com/package/@earendil-works/pi-durable) 1.6.0 inside a Cloudflare Durable Object. Its features follow [OpenInstinct](https://github.com/Merit-Systems/OpenInstinct), with Telegram in place of iMessage and a Linux sandbox added.

Steps S0 to S9 of the [plan](docs/plan.md) are done, and the web app is rebuilt on shadcn/ui. You sign in with a one-time code sent to your email, then chat with the agent on the web or in Telegram. Web chat loads older messages as you scroll up, back to the first one, and keeps your place while new ones arrive. Answers show headings, lists, tables and code as formatted text in both places. It answers with GPT-6.2 Sol. It saves your name, contact details and preferences as you state them, without asking first. You can edit or delete anything it saved on the Memory page. It also runs reminders and routines on a schedule and sends the results to Telegram. A risky tool waits until you tap Approve or Deny on the web card or on the bot's Telegram message, and every risky action and Telegram send is written to an audit log. Sending an email and creating a calendar event are risky tools. A Telegram message too long to show the whole request has no buttons and links to the web card.

The agent searches the web and reads pages through Exa. Each page it reads is written to the audit log. After you link Google on the Settings tab, it reads Gmail, Google Calendar and Google Contacts, saves Gmail drafts, sends email, and creates calendar events. Text that someone else wrote reaches the model inside an `<untrusted>` tag, with codes, keys and card numbers removed.

The vault keeps your logins, cards and notes encrypted. When the agent needs one, it shows a form in web chat, or sends a link from Telegram, and you type the value there. The agent sees only a handle such as `{{vault:github}}`, and a stored value that shows up in chat or tool output is replaced with its handle. The browser worker fills a login or card into the focused form when the form's frame is on that secret's allowlist. Screenshots cover the filled fields. A command in the sandbox uses a note secret by sending its handle in a header of an `https` request, such as `curl -H "Authorization: Bearer {{vault:github-token}}" https://api.github.com/user`. The value is swapped in outside the sandbox, only when the host is approved and the request's origin is on that secret's allowlist. The response comes back only once it has fully arrived, with the value replaced by its handle in the body and the headers, so the value never reaches the sandbox. Each use is written to the audit log, and so is each refused use on an approved host.

The agent hands browser work to a browser worker on Kernel. The worker writes Playwright scripts first, acts on accessibility refs when a script cannot find a control, and uses the mouse, keyboard and screenshots last. Each task shows as a card in web chat with the live browser. Press **Take over** to click and type in it, **Full screen** to fill the window, and **Stop** to end the task and close its browser. The worker asks you, on Telegram and in web chat, before it posts, sends, buys, or deletes anything. When you ask for a picture, the worker saves the screen, the whole page, one part of it, or an image on it. Web chat shows the images inline, and Telegram sends them as photos.

The agent runs commands in a Linux sandbox, a container of your own. It can start a web server there and share it. It sends you a link such as `https://<token>.pidurableagent.app/` that opens the server in your browser. Each link has a hostname of its own, under a domain that serves nothing else, so a page from the sandbox cannot use your sign-in to the app. Anyone with the link can open it without signing in. A link works until the sandbox stops, which is 10 minutes after the last command or page request, and for 24 hours at most. Stopping the sandbox ends every link.

- [SPEC.md](SPEC.md) lists the requirements.
- [docs/plan.md](docs/plan.md) holds the decisions and steps for the work left. The git history holds the evidence for the steps already built.

## Architecture

Each user gets one `UserAgent` Durable Object. It hosts the Pi harness and keeps all of that user's state in its own SQLite database. D1 holds only the sign-in tables and the Telegram account link.

```
web app ──WebSocket──┐
                     ├─> Worker ──> UserAgent DO (Pi harness, SQLite, alarm)
Telegram ──webhook───┘      │          ├─> AI Gateway ──> model
                            │          ├─> Kernel browser
                            │          ├─> R2 (files and images)
                            │          └─> UserSandbox DO ──> container
                            └─> D1 (Better Auth, Telegram link)
```

Four rules shape the design:

- The Worker checks the caller before it reaches a Durable Object. A web request needs a session cookie. A Telegram update needs the webhook secret header and a linked sender.
- Long work runs on the Durable Object alarm and Pi wake-ups, so it survives eviction. Nothing waits in memory.
- A risky tool, such as one that sends an email, pauses in Pi's `beforeTool` hook until the owner approves that exact call. An audit row is written before the call runs.
- The sandbox gets no model key and no vault value. Its outbound traffic goes through a Worker that allows only approved hosts.

The sandbox is a second Durable Object, `UserSandbox`, that owns one container for each user. The container starts with no Internet access, so everything that enters or leaves it takes one of four paths:

```
commands   UserAgent ──exec, read, write, stop──> UserSandbox DO ──> container
requests   container ──each HTTP and HTTPS request──> SandboxEgress ──> UserAgent ──> approved host
saves      container <──/workspace──> DirectoryBackupGateway <──> R2
previews   browser ──<token>.<PREVIEW_DOMAIN>──> Worker ──> UserSandbox DO ──> container port
```

- `UserSandbox` (`src/sandbox/`) is named by the user's id. It starts the container, runs one command at a time, saves `/workspace` to R2, and stops the container after 10 idle minutes.
- `SandboxEgress` only forwards each request to `UserAgent`, which decides (`src/agent/sandbox/`). `UserAgent` refuses a host the owner has not approved. It swaps a vault handle in a header for its value, and it masks the response to that request.
- For a preview, the Worker checks the hostname before every route, so a preview hostname never reaches the app's routes or its session check. The Worker asks `UserAgent` which port and session the token names, then forwards the request.

The [plan](docs/plan.md#decisions-for-the-steps-left) has the decisions for the work left.

## Tech stack

| Layer | Choice | Version | Status |
|---|---|---|---|
| Runtime | Cloudflare Workers with `nodejs_compat` | compat date 2026-11-20 | In use |
| Tooling | `wrangler` | 4.168.0 | In use |
| Package manager | Bun | 1.4.4 | In use |
| Language | TypeScript | 5.9.3 | In use |
| Lint and format | Biome | 2.6.9 | In use |
| Tests | Vitest with `@cloudflare/vitest-plugin`, on workerd | 4.1.12, 1.9.2 | In use |
| Agent runtime | `@earendil-works/pi-durable` | 1.6.0 | In use |
| Models | GPT-6.2 Sol through Cloudflare AI Gateway and Pi's `cloudflare-ai-gateway` provider | | In use |
| Web app | Vite and React, served as Workers static assets | 8.1.7, 19.2.9 | In use |
| Auth | `better-auth` with an email one-time code, on D1 | 1.7.28 | In use |
| Messaging | Telegram Bot API over `fetch` | | In use |
| Email | Cloudflare Email Service `send_email` binding | | In use |
| Web search | Exa over `fetch` | | In use |
| Google | Gmail, Calendar and People REST APIs over `fetch`, tokens from Better Auth | | In use |
| Browser | Kernel, through `@onkernel/sdk` | 0.154.0 | In use |
| Sandbox | A container per user, driven by the `UserSandbox` Durable Object, with `@cloudflare/sandbox` | 1.0.3 | In use |

| Binding | Type | Purpose |
|---|---|---|
| `USER_AGENT` | Durable Object, SQLite | One per user. Owns the user's state and the Pi harness. |
| `USER_SANDBOX` | Durable Object, SQLite, with a container | One per user. Owns the user's Linux container. |
| `DB` | D1 | The Better Auth tables and the Telegram link. |
| `FILES` | R2 | Private storage for uploaded images and files. |
| `EMAIL` | `send_email` | Sends the sign-in code. |
| Cron `*/5 * * * *` | Trigger | A watchdog that rearms the alarm. |

## Run it locally

You need Bun 1.4.4, and Docker running for `bun run dev`, which builds the sandbox image.

1. Install the dependencies:

   ```bash
   bun install
   ```

2. Copy the example settings. The comment above each value names the step that first needs it, so most values can stay empty for now:

   ```bash
   cp .dev.vars.example .dev.vars
   ```

3. In `.dev.vars`, set `OWNER_EMAIL` to your address and `BETTER_AUTH_SECRET` to a random value. This command prints one:

   ```bash
   openssl rand -base64 32
   ```

4. Create the sign-in tables in the local D1 database:

   ```bash
   bunx wrangler d1 migrations apply DB --local
   ```

5. Start the Worker:

   ```bash
   bun run dev
   ```

6. Open `http://localhost:8787`, enter your `OWNER_EMAIL` address, and click **Send code**. The local `send_email` binding sends nothing. It prints the message in the `wrangler dev` output, and the subject line holds the code.

`bun run dev` sets `PREVIEW_DOMAIN` to `preview.localhost`, so a link that the agent shares opens as `http://<token>.preview.localhost:8787/`.

Telegram cannot reach `localhost`. To test the bot locally, run a `cloudflared` tunnel to port 8787 and point the webhook at it with `bun scripts/telegram-webhook.ts <tunnel URL>`. The tunnel needs outbound port 7844.

To run the typecheck, the linter, and the tests, use this command:

```bash
bun run check
```

The container tests need Docker. They build the sandbox image first, which takes minutes the first time:

```bash
bun run test:sandbox
```

## Where to look

| Path | What it holds |
|---|---|
| `src/worker.ts` | The fetch router, the `scheduled()` handler, and the Durable Object exports. |
| `src/agent/user-agent.ts` | The `UserAgent` Durable Object. It opens the Pi harness, owns the alarm, and serves the chat socket. |
| `src/agent/harness.ts` | The model access and the Pi registry. |
| `src/agent/reply.ts` | The durable task that answers one Telegram message and sends the reply text and images. |
| `src/auth/` | The Better Auth options, the owner check, and the Telegram link codes. |
| `src/channels/` | The `Channel` type and the Telegram client. |
| `src/agent/browser/` | Browser task and session rows, browser images, and the worker's prompts. |
| `src/agent/tools/` | The tools the model can call. `run-browser.ts` is the coordinator's browser tool, and the `browser-*.ts` files hold the worker's tools, which `browser-worker.ts` gathers. |
| `src/agent/vault/` | The vault, the mask, and `openSecret`, the only decrypt-for-use function. |
| `src/sandbox/` | The `UserSandbox` Durable Object, which starts the user's container and runs commands and file operations in it, and the image's Dockerfile. `src/agent/tools/sandbox.ts` holds the tools that call it. |
| `src/integrations/` | The Exa, Google, and Kernel clients. Only these files read their keys and tokens. |
| `migrations/` | D1 migrations. `scripts/auth-migration.ts` regenerates `0001_better_auth.sql`. |
| `scripts/telegram-webhook.ts` | Points the bot's webhook at a URL. |
| `web/` | The web app: sign-in, Chat, Memory, Vault and Settings, built from shadcn/ui components. |
| `test/` | Behavior tests that run on workerd. `test/worker.ts` swaps the model for Pi's faux provider. Each file starts its own workerd and applies the D1 migrations, about 3s, so add a new test to the file that covers its area rather than a new file. |
| `test/sandbox/` | Container tests, run by `bun run test:sandbox` against a real container. The other tests use a fake sandbox. |
| `test/durations.json` | Seconds per test file, which balance the CI shards. `bun scripts/test-durations.ts` re-records it. |
| `.github/workflows/ci.yml` | CI and the production deploy. |

## Deploy

GitHub Actions runs the same checks as `bun run check` on every push: `bun run check:static` in one job and the tests split across four parallel jobs with `vitest --shard`. The shards are balanced by the per-file seconds in `test/durations.json`; run `bun scripts/test-durations.ts` to refresh them when one shard keeps finishing last. A pull request shows the checks of its branch's push, so CI does not run its commits twice. A newer push to a branch other than `main` cancels that branch's older run; every push to `main` runs to the end. Each job stops after 10 minutes. A push that changes only Markdown files runs nothing, which matches the pre-commit hook. After a push to `main` passes, it deploys with `bunx wrangler deploy`. The deploy fails unless production `/health` returns 200.

To deploy your own copy, follow these steps:

1. Create the D1 database, and put the `database_id` that the command prints into `wrangler.jsonc`:

   ```bash
   bunx wrangler d1 create pi-durable-personal-agent
   ```

2. Create the R2 bucket:

   ```bash
   bunx wrangler r2 bucket create pi-durable-personal-agent-files
   ```

3. In the GitHub repository settings, add the `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` secrets. Give the token **Workers Scripts: Edit**, **Containers: Edit**, and **D1: Edit**. CI runs `wrangler d1 migrations apply --remote` before each deploy, and that command fails with error 7403 when the token has no D1 permission.
4. In AI Gateway, open the `default` gateway and store your OpenAI API key under **Provider Keys**, with the alias `default`. If the gateway does not exist yet, create it with that name. To run another model, store that provider's key and set `MODEL` to an id from Pi's `cloudflare-ai-gateway` catalog, which has no provider prefix, such as `gpt-6.2-sol` or `claude-sonnet-5-5`.
5. Add a domain to your Cloudflare account, then onboard it in **Email Service** > **Email Sending**. Set `EMAIL_FROM` in `wrangler.jsonc` to an address on that domain. On the Workers Free plan, Email Service sends only to verified addresses, so verify `OWNER_EMAIL`.
6. Set `BETTER_AUTH_URL` in `wrangler.jsonc` to your Worker's production URL. `BROWSER_MODEL` picks the browser worker's model. Leave it empty to use `MODEL`.
7. Choose a domain for sandbox previews and add it to your Cloudflare account. It must serve no other site, and the app must not run on it or under it. Set `PREVIEW_DOMAIN` in `wrangler.jsonc` to that domain, or leave it empty to turn previews off. Then add two settings on that zone in the dashboard:
   - A DNS record of type `AAAA`, with name `*` and content `100::`, proxied.
   - Under **Workers Routes**, the route `*.<your domain>/*` to the Worker `pi-durable-personal-agent`.

   Do not put the route in `wrangler.jsonc`. With a `routes` entry, `wrangler dev` rewrites the host of every request, and previews stop working locally. Every link uses the first level of subdomains, because Universal SSL covers only that level.
8. Create a bot with [@BotFather](https://t.me/BotFather) and copy its token.
9. In Google Cloud, enable the Gmail, Google Calendar and People APIs. On the OAuth consent screen, add yourself as a test user. Create an OAuth client of type **Web application** with the redirect URI `<your worker URL>/api/auth/callback/google`.
10. Set the Worker secrets. Run this command once for each name, and paste the value when it asks:

   ```bash
   bunx wrangler secret put <NAME>
   ```

   | Name | Value |
   |---|---|
   | `CF_AIG_TOKEN` | An AI Gateway token. |
   | `BETTER_AUTH_SECRET` | A random value from `openssl rand -base64 32`. |
   | `OWNER_EMAIL` | The one address that can sign in. |
   | `TELEGRAM_BOT_TOKEN` | The token from @BotFather. |
   | `TELEGRAM_WEBHOOK_SECRET` | A random value from `openssl rand -hex 32`. |
   | `VAULT_MASTER_KEY` | A random value from `openssl rand -base64 32`. Losing it makes every vault secret unreadable. |
   | `EXA_API_KEY` | An API key from the Exa dashboard. |
   | `KERNEL_API_KEY` | An API key from the Kernel dashboard. |
   | `GOOGLE_CLIENT_ID` | The client ID of the Google OAuth client. |
   | `GOOGLE_CLIENT_SECRET` | The client secret of the Google OAuth client. |

11. Push to `main`, and wait for the deploy to pass.
12. Point the bot at the Worker. The script reads `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET` from the environment or from `.dev.vars`, and the secret must match the Worker secret:

    ```bash
    bun scripts/telegram-webhook.ts https://<your worker URL>
    ```

13. Sign in on the web, click **Link Telegram**, and open the link it shows. The bot answers "Linked." when the link works.
14. On the Settings tab, click **Link Google** and allow every permission. Google warns that it has not verified the app. Click **Continue**, since the app is yours.

Containers need the Workers Paid plan. Each remaining step in [docs/plan.md](docs/plan.md) lists the Worker secrets it needs. Before you push a step, set each of its secrets with `bunx wrangler secret put <NAME>`.

## Limits

- The worker decides which actions are consequential, so asking you first is a prompt rule, not a code guard. A page that tricks the worker can make it act without asking.
- `playwright_execute` runs code the model writes, so a hostile page can make the worker read a filled field. A vault value also passes through Kernel's API inside the fill script.
- The vault mask replaces a value in a tool result or a chat message only as plain text, JSON-escaped, URL-encoded, hex, base64, or base64url, and a card number only as digits split by spaces, dashes, or plus signs.
- In the sandbox, only a note secret of 8 or more printable ASCII characters, with no space at either end, goes into a header. A login, a card, or a handle in a URL or a body is not swapped. Store only the token part as the note and keep the scheme in the command, such as `Authorization: Basic {{vault:api-login}}`, because the mask knows only the stored text. A note that holds `Basic dXNlcjpwYXNz` is not masked where an origin repeats `dXNlcjpwYXNz` alone.
- A sandbox request that carries a secret waits for the whole response, up to 10 MiB, and then masks it. A larger response fails with 502, which includes a `git clone` of a private repository of that size. A streaming API shows nothing until it ends, a download cannot resume because `Range` is dropped, and the request fails after 600 s. A response compressed with anything but gzip or brotli fails with 502.
- The sandbox response mask knows the same forms as the chat mask. It misses a value that an origin returns in another form, such as an HTML entity, UTF-16 text, or a value inside a compressed file, the plain and JSON-escaped forms of a value that is not ASCII, and a value with capital letters that an origin returns as a header name, which arrives lowercased. An origin that holds the value can also return it later in a response to a request with no handle, which is not masked. The secret's allowlist is your trust in that origin.
- A preview link opens for anyone who has it, with no sign-in. Its token is 40 random hex characters. Your browser history keeps it, and so does the DNS resolver that looks up its hostname.
- A link opened more than 10 minutes after the last command or page request shows 503, because the sandbox stopped and its server with it. Ask the agent to start the server again and share a new link.
- A server must listen on `0.0.0.0`. In production, a server on `127.0.0.1` answers inside the sandbox but not through the link.
- A dev server that checks the `Host` header must allow the preview domain, such as `server.allowedHosts: [".pidurableagent.app"]` in Vite.
- An open WebSocket does not keep the sandbox running. The sandbox stops 10 minutes after the last command or HTTP request, even while a socket is open.
- Anyone with a link keeps the sandbox running by loading pages, for up to 24 hours, at about $0.03 an hour.
- A preview page runs in your browser, which reaches the whole Internet. A page the agent was tricked into writing can send what the sandbox holds to any site once you open it. Vault values and model keys never enter the sandbox, so they cannot leave this way. A page on the preview domain can also imitate the app's sign-in page.
- The route `*.<domain>/*` takes every subdomain of the preview domain that has no more specific route.
- The filter that hides one-time codes in untrusted text also hides ordinary six-digit numbers, such as a byte count.
- Replacing vault values with handles is a guard, not a proof. It misses a value split across two tool results, a value in the middle of a longer base64 string, and values under 8 characters, such as card security codes and expiry dates.
- While the OAuth consent screen is in **Testing** status, Google likely expires the refresh token after 7 days, and the agent then sends you the Settings link to link again. To avoid that, click **Publish app** on the consent screen. A personal app needs no verification, and Google keeps showing the unverified warning when you link.
