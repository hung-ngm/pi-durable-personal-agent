# Personal agent verification map

This directory is the maintained source for verifying what the owner can see and do in the personal agent. Read this index, then use the matching feature file as the recipe.

## Baseline preconditions

- Local: `wrangler dev` on `http://localhost:8787`, started by this run as [SKILL.md](../SKILL.md) Launch describes. Production: the deployed Worker, after CI is green for the commit under test.
- `verify.sh doctor [base-url]` prints `DOCTOR OK`.
- The browser is signed in as the owner, unless the journey is sign-in itself.
- `verify.sh run-dir` has printed this run's `RUN_DIR` and `MARKER`.
- Never drive a local instance that this run did not start.

## Driving conventions

- Find elements by role and name, placeholder or visible text. The handles are in SKILL.md.
- Type with real key events. Setting an input's value directly leaves the buttons disabled.
- Read stored state with a `fetch` from the signed-in page. Never write with `fetch`.
- Put `MARKER` in everything the run creates, and remove it before the run ends. Keep the evidence.
- Local and production share one recipe. Where they differ, the feature's Gotchas say so.

## Proof and skip reporting

- Capture the state before, the action, the page afterwards, and the stored state read back.
- Record the feature id, the entry point, the instance and the commit in each evidence file.
- Report a path you could not reach with the step that failed and the missing precondition.
- Do not report a skipped entry point as verified through a different one.

## Feature entry contract

Each file starts with an H1 and one paragraph on what the owner sees. Then exactly four H2 sections in this order: `Sub-features`, `How to get to it (user POV)`, `Driving it with the browser`, `Gotchas`. The driving section starts with `Preconditions:` and pairs each action with the result that proves it.

## Features

- [Sign-in](./sign-in.md) covers the emailed code, a wrong code, and an address that is not the owner's.
- [Chat](./chat.md) covers sending a message, the streamed answer, and reconnecting.
- [Memory page](./memory.md) covers Personal Info, profile facts and workstreams.
- [Reminders and routines](./routines.md) covers scheduling in chat, the Routines list, and a run that fires.
- [Telegram link](./telegram-link.md) covers linking the bot and chatting through it. Production only.
- [Vault](./vault.md) covers the setup card, masking, the Vault page, and a login filled by the browser worker.
- [Browser tasks](./browser.md) covers `run_browser`, the browser card, takeover, **Stop**, approvals, and images. Production only.
