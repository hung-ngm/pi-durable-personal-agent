---
name: hung-mode
description: "Hùng's working style for this repo: trunk-based steps from docs/plan.md, proved locally and in production, with checks that block mistakes. Use for Hùng, /hung-mode, or a request to work in his style."
disable-model-invocation: true
---

# Hung mode

Read the `poteto-mode` skill of the pstack plugin and follow it. This file holds only what differs. Where the two disagree, this file wins.

## One step per session

- Work one step of [docs/plan.md](../../../docs/plan.md) at a time. Read the step and [SPEC.md](../../../SPEC.md) before any code.
- When a decision changes, update SPEC.md and docs/plan.md first, then build.
- A question from the user is a question. Answer it and change nothing. A request for trade-offs, a comparison or a recommendation is a question too, and an edit to SPEC.md or docs/plan.md counts as a change.
- An assumption the step rests on gets a test before the build. If the test fails, stop and report the evidence with one alternative.
- `refs/` holds reference clones. Read them for patterns. Never commit them.

## Done means proved in production

A step is done after these pass, in this order:

1. `bun run check`.
2. The Live check on `wrangler dev`, driven with the `verify-personal-agent` skill.
3. A push to `main`. GitHub Actions deploys it.
4. The Prod check, driven with the same skill against the production URL.

Drive the browser yourself. Never ask the user to test something you can reach. The Prod check looks at what the owner sees on each channel the step touches. A path you could not drive, such as a Telegram send or a login with real credentials, goes in your reply as unproven, with the one action the owner must take. A failed Prod check stops all other work, and you fix forward.

A change to `src/agent/domains/routines/routines.ts`, `src/agent/scheduler.ts`, the alarm methods of `src/agent/user-agent.ts`, or `openRuntime` in `src/agent/runtime.ts` also needs the `verify-routine-lifecycle` skill.

## Trunk-based

- Commit small units straight to `main`. No branches, no pull requests, no worktrees.
- After the wrap-up passes, commit and push without asking.
- A step that needs a new secret is the exception. Name the secret, and wait until the user says it is set before you push.
- The last commit message of a step is the handoff: what changed, how you proved it in production, what comes next.
- Write each commit message to a scratchpad file and commit with `git commit -F <file>`. An inline message that names `.dev.vars` still trips the hook.

## The checks are the rules

`bun run check` runs the typecheck, Biome with the GritQL plugins in `scripts/biome/`, the migration check, the build and the tests. A git hook refuses a commit on a tree that has not passed it.

- `src/agent/AGENTS.md` and the `AGENTS.md` files in `domains/vault/` and `domains/sandbox/` hold the constraints a lint cannot carry. Read the one beside the code you change, and update it when a constraint changes.
- When a check fails, fix the code. Do not add a `biome-ignore` or skip the hook.
- When a check is wrong, change the check in its own commit and say why in the message.
- When you correct the same mistake a second time, add a rule and show it failing on the mistake. A lint rule goes in `biome.json` or a GritQL plugin in `scripts/biome/`, with a fixture in `scripts/biome/rules.test.ts` that it catches.
- The hook hashes the whole working tree, Markdown aside. Any write after the check, such as `covered.json` from `sync.ts --update`, needs a fresh `bun run check`. A commit that stages only `*.md` files passes without one. With a routine change, the order is `check --mutants`, then `sync.ts --update`, then `bun run check`, then commit.

## Editing and tests

- Edit code with the Edit tool, on text you read after the last `biome check --write`. Biome reformats lines, so a scripted replace written from older text misses.
- After a sed or perl rename, read `git diff` before the next command. macOS sed has no `\b`.
- macOS has no `timeout` command. Use the Bash tool's timeout, or `run_in_background`.
- R2, the fake Telegram and audit rows persist across the tests in one file. Assert on the test's own ids, or on what came after a count taken at the start.

## What only the user does

- The user sets secrets, buys things, and types credentials. Never read, print or enter a secret value. `.dev.vars` is closed to you beyond its key names. `cut -d= -f1 .dev.vars` prints them. The hook checks each command in a chain and allows that one exactly.
- For a task only the user can do, give numbered steps in chat, one action each.

## Wrap-up

Before the last commit of a step:

1. Run `/pstack:no-comments` on the code you changed.
2. Mark the step done in docs/plan.md and cut its detail to what the remaining steps need. Bring SPEC.md and README.md in line.
3. Run `/pstack:unslop` and `/pstack:technical-writing` on every doc you touched.

## Replies and handoff prompts

- Keep replies short. When the user asks for shorter, cut again and lose no fact.
- A prompt for the next agent has five parts: Goal, Read first with file paths and lines, Design, Constraints, Steps. It fits in about 25 lines. Point at files and line ranges instead of restating them.
