# pi-durable-personal-agent

A personal agent that one person deploys on their own Cloudflare account. You chat with it on the web or in Telegram. It remembers you, runs reminders and routines on a schedule, and works in a real browser and a Linux sandbox. It asks before it does anything risky, and secret values never reach the model.

The agent runs on [Pi Durable](https://www.npmjs.com/package/@earendil-works/pi-durable) inside a Cloudflare Durable Object. Its features follow [OpenInstinct](https://github.com/Merit-Systems/OpenInstinct), with Telegram in place of iMessage and a Linux sandbox added.

[SPEC.md](SPEC.md) lists the requirements. [docs/plan.md](docs/plan.md) holds the one step left, S10. The code and the git history are the record of everything built.

## What it does

- **Chat.** You sign in with a one-time code sent to your email, then chat on the web or in Telegram. Both show headings, lists, tables and code as formatted text.
- **Memory.** The agent saves your name, contact details and preferences as you state them, without asking first. You edit or delete them on the Memory page.
- **Schedules.** The agent runs reminders and routines on a schedule and sends the results to Telegram.
- **Approvals.** A risky tool, such as one that sends an email or creates a calendar event, waits until you tap **Approve** or **Deny** on the web card or on the bot's Telegram message. A request too long for a Telegram message has no buttons and links to the web card. Every risky action and every Telegram send is written to an audit log.
- **Web and Google.** The agent searches the web and reads pages through Exa. After you link Google on the Settings tab, it reads Gmail, Google Calendar and Google Contacts, saves Gmail drafts, sends email, and creates calendar events. Text that someone else wrote reaches the model inside an `<untrusted>` tag, with codes, keys and card numbers removed.
- **Vault.** The vault keeps your logins, cards and notes encrypted. When the agent needs one, it shows a form in web chat, or sends a link from Telegram, and you type the value there. The agent sees only a handle such as `{{vault:github}}`. A stored value that shows up in chat or tool output is replaced with its handle.
- **Browser.** The agent hands browser work to a browser worker on Kernel. Each task shows as a card in web chat with the live browser. Press **Take over** to click and type in it, **Full screen** to fill the window, and **Stop** to end the task and close its browser. The browser worker asks you before it posts, sends, buys, or deletes anything. It fills a login or a card into the focused form when the form's frame is on that secret's allowlist, and screenshots cover the filled fields. When you ask for a picture, web chat shows it inline and Telegram sends it as a photo.
- **Sandbox.** The agent runs commands in a Linux container of your own. Files in `/workspace` survive a stop, and the sandbox stops after 10 idle minutes. A command reaches only the hosts you approved. A command uses a note secret by sending its handle in a header of an `https` request, such as `curl -H "Authorization: Bearer {{vault:github-token}}" https://api.github.com/user`. The value is swapped in outside the sandbox, only when the request's origin is on that secret's allowlist. The response comes back with the value replaced by its handle. Each use and each refused use is written to the audit log.
- **Previews.** The agent can start a web server in the sandbox and send you a link such as `https://<token>.<your preview domain>/`. Each link has a hostname of its own, under a domain that serves nothing else, so a page from the sandbox cannot use your sign-in to the app. Anyone with the link can open it without signing in. A link works until the sandbox stops, and for 24 hours at most.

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
- A risky tool pauses in Pi's `beforeTool` hook until the owner approves that exact call. An audit row is written before the call runs.
- The sandbox gets no model key and no vault value, and its container starts with no Internet access.

`UserSandbox` is a second Durable Object that owns one container for each user. Everything that enters or leaves the container takes one of four paths:

```
commands   UserAgent ──exec, read, write, stop──> UserSandbox DO ──> container
requests   container ──each HTTP and HTTPS request──> SandboxEgress ──> UserAgent ──> approved host
saves      container <──/workspace──> DirectoryBackupGateway <──> R2
previews   browser ──<token>.<PREVIEW_DOMAIN>──> Worker ──> UserSandbox DO ──> container port
```

- `UserSandbox` (`src/sandbox/`) is named by the user's id. It starts the container, runs one command at a time, saves `/workspace` to R2, and stops the container after 10 idle minutes.
- `SandboxEgress` only forwards each request to `UserAgent`, which decides (`src/agent/sandbox/`). `UserAgent` refuses a host the owner has not approved. It swaps a vault handle in a header for its value, and it masks the response to that request.
- For a preview, the Worker checks the hostname before every route, so a preview hostname never reaches the app's routes or its session check. The Worker asks `UserAgent` which port and session the token names, then forwards the request.

## Run it locally

You need Bun 1.4.4, and Docker running for `bun run dev`, which builds the sandbox image.

1. Install the dependencies:

   ```bash
   bun install
   ```

2. Copy the example settings. Most values can stay empty for now:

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

Each test file starts its own workerd and applies the D1 migrations, which takes about 3 s. Add a new test to the file that covers its area. If you add a test file, run `bun scripts/test-durations.ts`. It records the seconds per file that balance the CI shards.

## Deploy

A push to `main` runs the checks in GitHub Actions and then deploys with `bunx wrangler deploy`. The deploy fails unless production `/health` returns 200. A push that changes only Markdown files runs nothing.

You need the Workers Paid plan, because containers need it. To deploy your own copy, follow these steps:

1. Create the D1 database, and put the `database_id` that the command prints into `wrangler.jsonc`:

   ```bash
   bunx wrangler d1 create pi-durable-personal-agent
   ```

2. Create the R2 bucket:

   ```bash
   bunx wrangler r2 bucket create pi-durable-personal-agent-files
   ```

3. In the GitHub repository settings, add the `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` secrets. Give the token **Workers Scripts: Edit**, **Containers: Edit**, and **D1: Edit**. CI runs `wrangler d1 migrations apply --remote` before each deploy, and that command fails with error 7403 when the token has no D1 permission.
4. Set `AI_GATEWAY_ACCOUNT_ID` in `wrangler.jsonc` to your Cloudflare account ID. In AI Gateway, open the `default` gateway, or create it with that name. Store the API key of your model's provider under **Provider Keys**, with the alias `default`. Set `MODEL` to an id from Pi's `cloudflare-ai-gateway` catalog, which has no provider prefix, such as `gpt-6.2-sol` or `claude-sonnet-5-5`. `BROWSER_MODEL` picks the browser worker's model, and an empty value uses `MODEL`.
5. Add a domain to your Cloudflare account, then onboard it in **Email Service** > **Email Sending**. Set `EMAIL_FROM` in `wrangler.jsonc` to an address on that domain. On the Workers Free plan, Email Service sends only to verified addresses, so verify `OWNER_EMAIL`.
6. Set `BETTER_AUTH_URL` in `wrangler.jsonc` to your Worker's production URL.
7. Choose a domain for sandbox previews and add it to your Cloudflare account. It must serve no other site, and the app must not run on it or under it. Set `PREVIEW_DOMAIN` in `wrangler.jsonc` to that domain, or leave it empty to turn previews off. Use the zone's own name and not a subdomain of it, because Universal SSL covers only the first level of subdomains. Then add two settings on that zone in the dashboard:
   - A DNS record of type `AAAA`, with name `*` and content `100::`, proxied.
   - Under **Workers Routes**, the route `*.<your domain>/*` to the Worker `pi-durable-personal-agent`.

   Do not put the route in `wrangler.jsonc`. With a `routes` entry, `wrangler dev` rewrites the host of every request, and previews stop working locally.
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

## Limits

- The browser worker decides which actions are consequential, so asking you first is a prompt rule, not a code guard. A page that tricks the browser worker can make it act without asking.
- `playwright_execute` runs code the model writes, so a hostile page can make the browser worker read a filled field. A vault value also passes through Kernel's API inside the fill script.
- The vault mask replaces a value in a tool result or a chat message only as plain text, JSON-escaped, URL-encoded, hex, base64, or base64url, and a card number only as digits split by spaces, dashes, or plus signs.
- Replacing vault values with handles is a guard, not a proof. It misses a value split across two tool results, a value in the middle of a longer base64 string, and values under 8 characters, such as card security codes and expiry dates.
- In the sandbox, only a note secret of 8 or more printable ASCII characters, with no space at either end, goes into a header. A login, a card, or a handle in a URL or a body is not swapped. Store only the token part as the note and keep the scheme in the command, such as `Authorization: Basic {{vault:api-login}}`, because the mask knows only the stored text. A note that holds `Basic dXNlcjpwYXNz` is not masked where an origin repeats `dXNlcjpwYXNz` alone.
- A sandbox request that carries a secret waits for the whole response, up to 10 MiB, and then masks it. A larger response fails with 502, which includes a `git clone` of a private repository of that size. A streaming API shows nothing until it ends, a download cannot resume because `Range` is dropped, and the request fails after 600 s. A response compressed with anything but gzip or brotli fails with 502.
- The sandbox response mask knows the same forms as the chat mask. It misses a value that an origin returns in another form, such as an HTML entity, UTF-16 text, or a value inside a compressed file, the plain and JSON-escaped forms of a value that is not ASCII, and a value with capital letters that an origin returns as a header name, which arrives lowercased. An origin that holds the value can also return it later in a response to a request with no handle, which is not masked. The secret's allowlist is your trust in that origin.
- A preview link opens for anyone who has it, with no sign-in. Its token is 40 random hex characters. Your browser history keeps it, and so does the DNS resolver that looks up its hostname.
- A link opened more than 10 minutes after the last command or page request shows 503, because the sandbox stopped and its server with it. Ask the agent to start the server again and share a new link.
- A server must listen on `0.0.0.0`. In production, a server on `127.0.0.1` answers inside the sandbox but not through the link.
- A dev server that checks the `Host` header must allow the preview domain, such as `server.allowedHosts: [".<your preview domain>"]` in Vite.
- An open WebSocket does not keep the sandbox running. The sandbox stops 10 minutes after the last command or HTTP request, even while a socket is open.
- Anyone with a link keeps the sandbox running by loading pages, for up to 24 hours, at about $0.03 an hour.
- A preview page runs in your browser, which reaches the whole Internet. A page the agent was tricked into writing can send what the sandbox holds to any site once you open it. Vault values and model keys never enter the sandbox, so they cannot leave this way. A page on the preview domain can also imitate the app's sign-in page.
- The route `*.<domain>/*` takes every subdomain of the preview domain that has no more specific route.
- The filter that hides one-time codes in untrusted text also hides ordinary six-digit numbers, such as a byte count.
- While the OAuth consent screen is in **Testing** status, Google likely expires the refresh token after 7 days, and the agent then sends you the Settings link to link again. To avoid that, click **Publish app** on the consent screen. A personal app needs no verification, and Google keeps showing the unverified warning when you link.
