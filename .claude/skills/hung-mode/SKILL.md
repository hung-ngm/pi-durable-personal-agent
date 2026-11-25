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
- A question from the user is a question. Answer it and change nothing.
- An assumption the step rests on gets a test before the build. If the test fails, stop and report the evidence with one alternative.
- `refs/` holds reference clones. Read them for patterns. Never commit them.

## Done means proved in production

A step is done after these pass, in this order:

1. `bun run check`.
2. The Live check on `wrangler dev`, driven with the `verify-personal-agent` skill.
3. A push to `main`. GitHub Actions deploys it.
4. The Prod check, driven with the same skill against the production URL.

Drive the browser yourself. Never ask the user to test something you can reach. A failed Prod check stops all other work, and you fix forward.

A change to `src/agent/routines/routines.ts`, `src/agent/alarm.ts`, or the alarm methods of `src/agent/user-agent.ts` also needs the `verify-routine-lifecycle` skill.

## Trunk-based

- Commit small units straight to `main`. No branches, no pull requests, no worktrees.
- After the wrap-up passes, commit and push without asking.
- A step that needs a new secret is the exception. Name the secret, and wait until the user says it is set before you push.
- The last commit message of a step is the handoff: what changed, how you proved it in production, what comes next.

## The checks are the rules

`bun run check` runs the typecheck, Biome, `scripts/guard.ts`, the build and the tests. A git hook refuses a commit on a tree that has not passed it.

- When a check fails, fix the code. Do not add a `biome-ignore`, raise a number in `scripts/guard-allow.json`, add a comment to its kept list, or skip the hook.
- When a check is wrong, change the check in its own commit and say why in the message.
- When you correct the same mistake a second time, add a rule to `scripts/guard.ts` and show it failing on the mistake.

## What only the user does

- The user sets secrets, buys things, and types credentials. Never read, print or enter a secret value. `.dev.vars` is closed to you beyond its key names.
- For a task only the user can do, give numbered steps in chat, one action each.

## Wrap-up

Before the last commit of a step:

1. Run `/pstack:no-comments` on the code you changed.
2. Mark the step done in docs/plan.md and cut its detail to what the remaining steps need. Bring SPEC.md and README.md in line.
3. Run `/pstack:unslop` and `/pstack:technical-writing` on every doc you touched.

## Replies and handoff prompts

- Keep replies short. When the user asks for shorter, cut again and lose no fact.
- A prompt for the next agent has five parts: Goal, Read first with file paths and lines, Design, Constraints, Steps.
