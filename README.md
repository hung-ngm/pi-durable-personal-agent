# pi-durable-personal-agent

A personal agent that one person deploys on their own Cloudflare account. You chat with it on the web or in Telegram. It remembers you, runs reminders and routines on a schedule, and works in a real browser and a Linux sandbox. It asks before it does anything risky, and secret values never reach the model.

The agent runs on [Pi Durable](https://www.npmjs.com/package/@earendil-works/pi-durable) 1.6.0 inside a Cloudflare Durable Object. Its features follow [OpenInstinct](https://github.com/Merit-Systems/OpenInstinct), with Telegram in place of iMessage and a Linux sandbox added.

Steps S0 to S2 of the [plan](docs/plan.md) are done. You can chat with the agent on the web, and it answers with Claude Opus 5.5. Until S3 adds email sign-in, a temporary owner token, `DEV_OWNER_TOKEN`, unlocks the chat page. Telegram and sign-in arrive in S3.

- [SPEC.md](SPEC.md) lists the requirements.
- [docs/plan.md](docs/plan.md) holds the design decisions, the build steps, and the evidence for each step.

## Architecture

Each user gets one `UserAgent` Durable Object. It hosts the Pi harness and keeps all of that user's state in its own SQLite database. D1 holds only the sign-in tables and the Telegram account link.

```
web app ──WebSocket──┐
                     ├─> Worker ──> UserAgent DO (Pi harness, SQLite, alarm)
Telegram ──webhook───┘      │          ├─> AI Gateway ──> model
                            │          ├─> Kernel browser
                            │          ├─> Sandbox DO ──> container
                            │          └─> R2 (files and images)
                            └─> D1 (Better Auth, Telegram link)
```

Four rules shape the design:

- The Worker checks the caller before it reaches a Durable Object. A web request needs a session cookie. A Telegram update needs the webhook secret header and a linked sender.
- Long work runs on the Durable Object alarm and Pi wake-ups, so it survives eviction. Nothing waits in memory.
- A risky tool, such as one that sends an email, pauses in Pi's `beforeTool` hook until the owner approves that exact call. An audit row is written before the call runs.
- The sandbox gets no model key and no vault value. Its outbound traffic goes through a Worker that allows only approved hosts.

The [plan's Architecture section](docs/plan.md#architecture) has the full decision table, the module layout, the core types, and the request flows.

## Tech stack

| Layer | Choice | Version | Status |
|---|---|---|---|
| Runtime | Cloudflare Workers with `nodejs_compat` | compat date 2026-11-20 | In use |
| Tooling | `wrangler` | 4.168.0 | In use |
| Package manager | Bun | 1.4.4 | In use |
| Language | TypeScript | 5.9.3 | In use |
| Lint and format | Biome | 2.6.9 | In use |
| Tests | Vitest with `@cloudflare/vitest-plugin`, on workerd | 4.1.12, 1.9.2 | In use |
| Sandbox | A container per user, started from the `Sandbox` Durable Object | | In use |
| Agent runtime | `@earendil-works/pi-durable` | 1.6.0 | In use |
| Models | Claude Opus 5.5 through Cloudflare AI Gateway and Pi's `cloudflare-ai-gateway` provider | | In use |
| Web app | Vite and React, served as Workers static assets | 8.1.7, 19.2.9 | In use |
| Auth | `better-auth` with an email one-time code, on D1 | 1.7.28 | Planned, S3 |
| Messaging | Telegram Bot API over `fetch` | | Planned, S3 |
| Email | Cloudflare Email Service `send_email` binding | | Planned, S3 |
| Web search | Exa | | Planned, S7 |
| Browser | Kernel, through `@onkernel/sdk` | 0.154.0 | Planned, S8 |
| Sandbox files | `@cloudflare/sandbox` | 1.0.3 | Planned, S9 |

| Binding | Type | Purpose |
|---|---|---|
| `USER_AGENT` | Durable Object, SQLite | One per user. Owns the user's state and the Pi harness. |
| `SANDBOX` | Durable Object with a container | One Linux sandbox per user. The image is built from `src/sandbox/Dockerfile`. |
| `DB` | D1 | The Better Auth tables and the Telegram link. |
| `FILES` | R2 | Private storage for uploaded images and files. |
| `EMAIL` | `send_email` | Sends the sign-in code. |
| Cron `*/5 * * * *` | Trigger | A watchdog that rearms the alarm. |

## Run it locally

You need Bun 1.4.4 and Docker. Docker must be running, because `wrangler dev` and the tests both build the sandbox image.

1. Install the dependencies:

   ```bash
   bun install
   ```

2. Copy the example settings. The comment above each value names the step that first needs it, so most values can stay empty for now:

   ```bash
   cp .dev.vars.example .dev.vars
   ```

3. Start the Worker:

   ```bash
   bun run dev
   ```

4. In a second terminal, call the health endpoint:

   ```bash
   curl http://localhost:8787/health
   ```

   The response is `{"ok":true}`.

To run the typecheck, the linter, and the tests, use this command:

```bash
bun run check
```

## Where to look

| Path | What it holds |
|---|---|
| `src/worker.ts` | The fetch router, the `scheduled()` handler, and the Durable Object exports. |
| `src/agent/user-agent.ts` | The `UserAgent` Durable Object. It opens the Pi harness, owns the alarm, and serves the chat socket. |
| `src/agent/harness.ts` | The model access and the Pi registry. |
| `web/` | The chat page. |
| `src/sandbox/` | The `Sandbox` Durable Object and its Dockerfile. |
| `test/` | Behavior tests that run on workerd. `test/worker.ts` swaps the model for Pi's faux provider. |
| `.github/workflows/ci.yml` | CI and the production deploy. |

## Deploy

GitHub Actions runs `bun run check` on every push and pull request. After a push to `main` passes, it deploys with `bunx wrangler deploy`. The deploy fails unless production `/health` returns 200.

To deploy your own copy, follow these steps:

1. Create the D1 database, and put the `database_id` that the command prints into `wrangler.jsonc`:

   ```bash
   bunx wrangler d1 create pi-durable-personal-agent
   ```

2. Create the R2 bucket:

   ```bash
   bunx wrangler r2 bucket create pi-durable-personal-agent-files
   ```

3. In the GitHub repository settings, add the `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` secrets. Give the token **Workers Scripts: Edit**, **Containers: Edit**, **D1: Edit**, and **Email Sending: Edit**.
4. In AI Gateway, open the `default` gateway and store your Anthropic API key under **Provider Keys**. If the gateway does not exist yet, create it with that name.
5. Set the Worker secrets that the finished steps need:

   ```bash
   bunx wrangler secret put CF_AIG_TOKEN
   ```

   ```bash
   bunx wrangler secret put DEV_OWNER_TOKEN
   ```

6. Push to `main`.

Containers need the Workers Paid plan. From S2 on, each step in [docs/plan.md](docs/plan.md) lists the Worker secrets it needs. Before you push a step, set each of its secrets with `bunx wrangler secret put <NAME>`.
