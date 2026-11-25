# Personal agent spec

An open-source personal agent that one person deploys on their own Cloudflare account. It matches OpenInstinct's features and adds a Linux sandbox. The agent runtime is Pi Durable 1.6.0.

## Goal

The user texts the agent over iMessage or web chat. The agent remembers the user, runs scheduled work, uses a real browser and a Linux sandbox, and asks before it does anything risky. Secrets never reach the model.

## Before you write code

Do these steps in order.

Setup new repo pi-durable-personal-agent as private Github Repo.

1. From the repo root, setup these skills (pstack + matt-pocock skills). Follow the instructions

   (https://github.com/cursor/plugins/tree/main/pstack)
   (https://github.com/cursor/plugins/tree/main/harness/pstack/claude-code)
   (https://github.com/mattpocock/skills)
   (https://github.com/cloudflare/skills)
	

2. Add `refs/` to `.gitignore`. `refs` folder contains the source reference codebase. Never commit anything under `refs/`.
3. Clone the reference repos into `refs/:
	- `https://github.com/Merit-Systems/OpenInstinct`, the feature reference. Port its behaviour, not its Vercel APIs.
	- `https://github.com/earendil-works/pi-durable-cloudflare`, the base structure for the Durable Object and alarms.
	- The pi-durable source repo. Find it in the `repository` field of `npm view @earendil-works/pi-durable@1.6.0`. Read all files in `packages/durable/test/examples/`.
	- `https://github.com/CopilotKit/openfuse`, the approval queue design.
	- `https://github.com/CopilotKit/OpenBot`, the approval and audit data model in `api/openapi/approvals.yaml`.
	- `https://github.com/Crokily/pi-durable-bot`, secret masking in `src/core/secrets.ts`.
	- `https://github.com/smixs/pi-durable-telegram`, inbound dedupe in `src/channel/intake.ts`.
	- `https://github.com/cloudflare/agents`, the Pi harness example.
5. Save the docs you need as Markdown in `refs/docs/`. Start with these:
	- Cloudflare: `https://developers.cloudflare.com/llms.txt`. Get the pages for Durable Objects, the Sandbox SDK, AI Gateway, R2, D1, and Cron Triggers.
	- Cloudflare Pi harness: `https://developers.cloudflare.com/agents/harnesses/pi/`.
	- Kernel: `https://www.kernel.sh/docs`. Get the pages for profiles, live view, standby, and CDP.
	- Linq: the API and webhook docs linked from the `@linqapp/sdk` README.
	- Better Auth: `https://www.better-auth.com/docs`. Get the pages for Cloudflare, D1, phone number sign-in, and Google.
6. Write `refs/NOTES.md` with the patterns you will reuse. Give each pattern a file path.

## Stack

Pin every version exactly.

- Package manager: Bun (https://github.com/secondsky/claude-skills/tree/main/plugins/bun)
    (https://bun.com/docs)
- Agent runtime: `@earendil-works/pi-durable@1.6.0`. Storage written by 1.6 cannot roll back to 1.5.
- Platform: Cloudflare Workers with `nodejs_compat`, and `wrangler@4.168.0`.
- App state: one SQLite-backed Durable Object per user, named `UserAgent`.
- Auth: `better-auth@1.7.28` on D1. (https://better-auth.com/docs) (https://github.com/better-auth/skills) (https://github.com/better-auth/better-auth)
- Models: Cloudflare AI Gateway, through Pi's `cloudflare-ai-gateway` provider.
- iMessage: Linq, through `@linqapp/sdk@0.86.5`.
- Browser: Kernel, through `@onkernel/sdk@0.154.0`. Do not bundle `@onkernel/browser-loop`, because it needs Node and `sharp`.
- Sandbox: `@cloudflare/sandbox@1.0.3`.
- Files: a private R2 bucket.
- Web search: Exa.

## Features

### Chat

- The user chats in a web app over a WebSocket.
- The user texts the agent over iMessage through Linq. Images go to R2.
- The same message delivered twice creates one task.

### Sign-in

- The user signs in with a phone number and a one-time code. Linq sends the code.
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
- The user taps **Approve** or **Deny** in the web app or replies over iMessage.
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

- One `UserAgent` Durable Object owns all state for its user. D1 holds only the Better Auth tables and the phone number lookup.
- Build the tool registry inside the Durable Object, never at module scope.
- Drive long work with alarms and Pi wake-ups. Do not wait in memory.
- Use the incoming message id as the Pi `requestId`.
- Give every outgoing side effect an `api.memo` key. Write an intent row before the call.
- After a crash, mark an unfinished side effect `outcome_unknown`. Do not retry it. Tell the user.
- Pi does not check who sends a signal. Check the user's identity before every `harness.signal()` call.
- Do the approval gate with Pi's `beforeTool` hook, a signal, and an approval row keyed on a hash of the tool name and the arguments.

## Out of scope

Payments and wallets, voice, a mobile app, Slack, and more than one user per deploy.

## Build order

Open one PR for each step. Each step must pass its tests before the next step starts.

1. Test that a Durable Object can open a CDP connection to a Kernel browser and read a page title. Test that a Durable Object tool call runs `echo ok` in the sandbox. If either test fails, stop and report.
2. Build the Durable Object, Pi, AI Gateway, and web chat.
3. Add sign-in and the iMessage channel.
4. Add memory and scheduled work.
5. Add approvals and the audit log.
6. Add the vault.
7. Add the Google tools.
8. Add the browser.
9. Add the sandbox.
10. Add the activity page, the README, and a deploy button.

## Done means

Tests run on Workers with `@cloudflare/vitest-pool-workers`. They check behaviour, not internals.

- A duplicate Linq webhook creates one task, and a bad signature is rejected.
- A risky tool pauses. The Durable Object is evicted. An approval resumes the tool, and the tool runs once with the original arguments.
- A denied or expired request blocks the tool and writes an audit row.
- A signal from anyone except the user is refused.
- A vault secret never appears in model input, history, tool output, screenshots, or the sandbox.
- Autofill refuses a page whose origin is not on the allowlist.
- A routine fires after eviction and follows its missed-run rule.
- A crash during a send gives `outcome_unknown` with no retry.
- A sandbox file survives a stop and restart.
- In `wrangler dev`, you sign in, chat, approve one email to yourself, run one browser task, and run one sandbox command.

Do not deploy to production and do not merge to main. End each PR with a handoff that says what changed, how you verified it, and what comes next.

## Configuration

- Secrets: `KERNEL_API_KEY`, `LINQ_API_V3_API_KEY`, `LINQ_WEBHOOK_SECRET`, `BETTER_AUTH_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `VAULT_MASTER_KEY`, `CF_AIG_TOKEN`, and `EXA_API_KEY`.
- Variables: `BETTER_AUTH_URL`, `AI_GATEWAY_ACCOUNT_ID`, `AI_GATEWAY_ID`, `MODEL`, and the Linq sender number.
- Bindings: the `USER_AGENT` Durable Object with a SQLite migration, the `Sandbox` Durable Object with its container image, D1 `DB`, R2 `FILES`, and a cron trigger at `*/5 * * * *`.
