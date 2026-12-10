# pi-durable-personal-agent

A personal agent that one person deploys on their own Cloudflare account. You chat with it on the web or in Telegram. It remembers you, runs reminders and routines on a schedule, and works in a real browser and a Linux sandbox. It asks before it does anything risky, and secret values never reach the model.

The agent runs on [Pi Durable](https://www.npmjs.com/package/@earendil-works/pi-durable) inside a Cloudflare Durable Object. Its features follow [OpenInstinct](https://github.com/Merit-Systems/OpenInstinct), with Telegram in place of iMessage and a Linux sandbox added.

[SPEC.md](SPEC.md) lists the features and the rules. [docs/plan.md](docs/plan.md) holds the one check left.

## Run it locally

You need Bun 1.4.4 and Docker.

1. Install the dependencies and copy the example settings:

   ```bash
   bun install
   cp .dev.vars.example .dev.vars
   ```

2. In `.dev.vars`, set `OWNER_EMAIL` to your address and `BETTER_AUTH_SECRET` to the output of `openssl rand -base64 32`. To chat, also set `CF_AIG_TOKEN` and add a line `AI_GATEWAY_ACCOUNT_ID=<your Cloudflare account ID>`, after the AI Gateway setup in step 3 of Deploy. The comment above each other key says what it is for.
3. Create the local sign-in tables and start the Worker:

   ```bash
   bunx wrangler d1 migrations apply DB --local
   bun run dev
   ```

4. Open `http://localhost:8787` and sign in. The code is in the subject line of the message that `wrangler dev` prints.

`bun run check` runs the typecheck, the linter, and the tests. `bun run test:container` runs the container tests, which need Docker.

## Deploy

A push to `main` runs the checks in GitHub Actions and then deploys. You need the Workers Paid plan, because containers need it.

1. Create the D1 database and the R2 bucket. Put the `database_id` that the first command prints into `wrangler.jsonc`:

   ```bash
   bunx wrangler d1 create pi-durable-personal-agent
   bunx wrangler r2 bucket create pi-durable-personal-agent-files
   ```

2. In the GitHub repository settings, add the `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` secrets. Give the token **Workers Scripts: Edit**, **Containers: Edit**, and **D1: Edit**. Steps 3 to 6 add repository variables on the same page, under **Variables**.
3. Set the repository variable `AI_GATEWAY_ACCOUNT_ID` to your Cloudflare account ID. In AI Gateway, create the `default` gateway and store your model provider's API key under **Provider Keys**, with the alias `default`. Set `MODEL` in `wrangler.jsonc` to an id from Pi's `cloudflare-ai-gateway` catalog, such as `claude-sonnet-5-5`.
4. Add a domain to your Cloudflare account and onboard it in **Email Service** > **Email Sending**. Set the repository variable `EMAIL_FROM` to an address on that domain.
5. Set the repository variable `BETTER_AUTH_URL` to your Worker's production URL.
6. For sandbox previews, use a domain on your account that serves no site. The email domain works. Set the repository variable `PREVIEW_DOMAIN` to that zone's own name, or leave it unset to turn previews off. On that zone, add two settings in the dashboard, and do not put the route in `wrangler.jsonc`:
   - A proxied DNS record of type `AAAA`, with name `*` and content `100::`.
   - Under **Workers Routes**, the route `*.<your domain>/*` to the Worker `pi-durable-personal-agent`.
7. Create a bot with [@BotFather](https://t.me/BotFather) and copy its token.
8. In Google Cloud, enable the Gmail, Google Calendar and People APIs. On the OAuth consent screen, add yourself as a test user. Create an OAuth client of type **Web application** with the redirect URI `<your worker URL>/api/auth/callback/google`.
9. Set each Worker secret with `bunx wrangler secret put <NAME>`:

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

10. Push to `main`, and wait for the deploy to pass.
11. Point the bot at the Worker. The script reads `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET` from the environment or from `.dev.vars`:

    ```bash
    bun scripts/telegram-webhook.ts https://<your worker URL>
    ```

12. Sign in on the web. On the Settings tab, click **Link Telegram** and open the link it shows. Then click **Link Google**.

## Deploy with the button

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/hung-ngm/pi-durable-personal-agent)

You need the Workers Paid plan. No one has deployed with the button yet, so if it fails, use Deploy above.

1. Before you click, do steps 3, 4, 7 and 8 of Deploy. The setup page asks for the values they give you, with a description for each.
2. After the deploy, add the DNS record and the route from step 6. Then do steps 11 and 12.

## Limits

- The browser worker asks before a consequential action only because its prompt says so. A page that tricks the browser worker can make it act without asking, or read a field that it filled from the vault.
- The vault mask knows a value only as plain text, JSON-escaped, URL-encoded, hex, base64, or base64url. It misses other forms, a value split across two tool results, and values under 8 characters.
- In the sandbox, only a note secret of 8 or more printable ASCII characters goes into a request header. A login, a card, or a handle in a URL or a body is not swapped.
- A sandbox request that carries a secret waits for the whole response. It fails over 10 MiB, after 600 s, and for a compression other than gzip or brotli.
- An origin that holds a secret can return it later, in a response that is not masked.
- Only `/workspace` survives a stop. The sandbox stops after 10 idle minutes, even while a WebSocket is open.
- A preview link opens for anyone who has it, with no sign-in. Whoever has it can keep the sandbox running for up to 24 hours, at about $0.03 an hour.
- A preview page runs in your browser. It can send what the sandbox holds to any site, and it can imitate the app's sign-in page.
- On `/activity`, a preview link's token shows as `<link>`. Open the link from the chat message that gave it.
- Removing a host on `/activity` stops only new requests to it. A request that is already open runs to its end.
- A preview server must listen on `0.0.0.0`, and a dev server that checks the `Host` header must allow the preview domain.
- The audit log is never trimmed. It grows for as long as the agent runs.
- The filter that hides one-time codes in untrusted text also hides other six-digit numbers.
- While the Google consent screen is in **Testing** status, Google likely expires the refresh token after 7 days. Click **Publish app** to avoid that.
