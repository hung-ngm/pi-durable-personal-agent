# pi-durable-personal-agent

A personal agent that one person deploys on their own Cloudflare account. You chat with it on the web or in Telegram. It remembers you, runs reminders and routines on a schedule, works in a real browser and a Linux sandbox, and asks before it does anything risky. Secret values never reach the model.

The agent runs on [Pi Durable](https://www.npmjs.com/package/@earendil-works/pi-durable) 1.6.0 inside a Cloudflare Durable Object. Its features follow [OpenInstinct](https://github.com/Merit-Systems/OpenInstinct), with Telegram in place of iMessage and a Linux sandbox added.

The project is early. Steps S0 and S1 of the [plan](docs/plan.md) are done. The production Worker answers `/health`, and spikes proved that a Durable Object can drive a Kernel browser and run a command in the sandbox. Chat, sign-in, and the agent itself arrive in S2 and S3.

- [SPEC.md](SPEC.md) lists the requirements.
- [docs/plan.md](docs/plan.md) has the design decisions, the build steps, and each step's evidence.

## Architecture

Every user gets one `UserAgent` Durable Object. It owns all of that user's state in its own SQLite database and hosts the Pi harness. D1 holds only the sign-in tables and the Telegram account link.

```
web app ──WebSocket──┐
                     ├─> Worker ──> UserAgent DO (Pi harness, SQLite, alarm)
Telegram ──webhook───┘      │          ├─> AI Gateway ──> model
                            │          ├─> Kernel browser (HTTPS, short CDP)
                            │          ├─> Sandbox DO ──> container
                            │          └─> R2 (files and images)
                            └─> D1 (Better Auth, Telegram link)
```

A few rules shape the design:

- The Worker checks who is calling before it reaches a Durable Object. A web request needs a session cookie. A Telegram update needs the webhook secret header and a linked sender.
- Long work runs on the Durable Object alarm and Pi wake-ups, so it survives eviction. Nothing waits in memory.
- A risky tool, such as sending an email, pauses in Pi's `beforeTool` hook until the owner approves that exact call. An audit row is written before the call runs.
- The sandbox gets no model key and no vault value. Outbound traffic goes through a Worker that allows only approved hosts.

The [Architecture section of the plan](docs/plan.md#architecture) has the full decision table, module layout, core types, and request flows.

## Tech stack

| Layer | Choice | Version | Status |
|---|---|---|---|
| Runtime | Cloudflare Workers with `nodejs_compat` | compat date 2026-11-20 | In use |
| Tooling | `wrangler` | 4.168.0 | In use |
| Package manager | Bun | 1.4.4 | In use |
| Language | TypeScript | 5.9.3 | In use |
| Lint and format | Biome | 2.6.9 | In use |
| Tests | Vitest with `@cloudflare/vitest-plugin`, on workerd | 4.1.12, 1.9.2 | In use |
| Sandbox | `@cloudflare/sandbox`, a container per user | 1.0.3 | In use (spike) |
| Browser | Kernel, through `@onkernel/sdk` | 0.154.0 | In use (spike) |
| Agent runtime | `@earendil-works/pi-durable` | 1.6.0 | Planned, S2 |
| Models | Cloudflare AI Gateway, through Pi's `cloudflare-ai-gateway` provider | | Planned, S2 |
| Auth | `better-auth` email one-time code, on D1 | 1.7.28 | Planned, S3 |
| Messaging | Telegram Bot API over `fetch` | | Planned, S3 |
| Email | Cloudflare Email Service `send_email` binding | | Planned, S3 |
| Web search | Exa | | Planned, S7 |

| Binding | Type | Purpose |
|---|---|---|
| `USER_AGENT` | Durable Object, SQLite | One per user. Owns state and the Pi harness. |
| `SANDBOX` | Durable Object with a container | One Linux sandbox per user. Image in `src/sandbox/Dockerfile`. |
| `DB` | D1 | Better Auth tables and the Telegram link. |
| `FILES` | R2 | Uploaded images and files. Private. |
| `EMAIL` | `send_email` | Sends the sign-in code. |
| Cron `*/5 * * * *` | Trigger | Watchdog that rearms the alarm. |

## Run it locally

You need Bun 1.4.4 and Docker. Docker must be running, because `wrangler dev` and the tests both build the sandbox image.

1. Install the dependencies:

   ```bash
   bun install
   ```

2. Copy the example settings. Each value in the file names the step that first needs it, so most can stay empty for now:

   ```bash
   cp .dev.vars.example .dev.vars
   ```

3. Start the Worker:

   ```bash
   bun run dev
   ```

4. In another terminal, check that it answers:

   ```bash
   curl http://localhost:8787/health
   ```

   You should see `{"ok":true}`.

Run the typecheck, the linter, and the tests together:

```bash
bun run check
```

The S1 spikes call real services. Each one starts its own `wrangler dev` on a free port and stops it when done. `spike:kernel` needs `KERNEL_API_KEY` in `.dev.vars` and prints `Example Domain`:

```bash
bun run spike:kernel
```

`spike:sandbox` prints `ok`:

```bash
bun run spike:sandbox
```

## Where to look

| Path | What it holds |
|---|---|
| `src/worker.ts` | The fetch router, the `scheduled()` handler, and the Durable Object exports. |
| `src/agent/user-agent.ts` | The `UserAgent` Durable Object. An empty class until S2. |
| `src/sandbox/` | The `Sandbox` Durable Object and its Dockerfile. |
| `test/` | Behavior tests that run on workerd. |
| `test/e2e/` | The S1 spike worker and the scripts that run it. |
| `.github/workflows/ci.yml` | CI and the production deploy. |

## Deploy

Every push and pull request runs `bun run check` in GitHub Actions. A push to `main` then deploys with `bunx wrangler deploy` and fails unless production `/health` returns 200.

To deploy your own copy, follow these steps:

1. Create the D1 database, and put the `database_id` it prints into `wrangler.jsonc`:

   ```bash
   bunx wrangler d1 create pi-durable-personal-agent
   ```

2. Create the R2 bucket:

   ```bash
   bunx wrangler r2 bucket create pi-durable-personal-agent-files
   ```

3. In the GitHub repository settings, add the `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` secrets. The token needs these permissions: **Workers Scripts: Edit**, **Containers: Edit**, **D1: Edit**, and **Email Sending: Edit**.
4. Push to `main`.

Containers need the Workers Paid plan. From S2 on, each step lists the Worker secrets it needs in [docs/plan.md](docs/plan.md). Set each one with `bunx wrangler secret put <NAME>` before you push that step.
