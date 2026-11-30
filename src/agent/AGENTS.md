# src/agent

Biome enforces the import rules below through `scripts/biome/src-imports.grit` and `sites.grit`. This file holds the reasons a lint cannot carry.

## Layers

- `user-agent.ts` is the Durable Object shell. `runtime.ts` builds the deps every domain needs and opens the Pi harness. `registry.ts` installs one extension per domain.
- `domains/<name>/index.ts` is a domain's only public file. Other code imports it as `#agent/domains/<name>`. An alias to any other file in a domain does not resolve.
- `core/` is shared plumbing. It imports no domain and nothing that composes the domains.
- A domain reaches the outside only through the deps type its `index.ts` exports. Adding a dependency to one domain touches that domain and `runtime.ts`.

## Durability

- A tool or task phase can run again after an eviction. A random value or an id goes through `api.memo`, so the rerun gets the same one.
- A side effect runs through `effects.run`, keyed so a rerun finds the first attempt. Nothing retries an effect that was interrupted: `settleInterruptedEffects` marks it `outcome_unknown` when the object opens.
- Rules take `now` as an argument. Only `user-agent.ts` reads the clock.

## runtime.ts

`harness`, `main`, `hub` and `toolsFor` are assigned after `openRuntime` builds the registry. The registry's tools need the harness, and the harness needs the registry. A single record behind a `ready()` accessor would hide the same cycle and make all of them unusable until `hub` exists, a wider window than now.

## scheduler.ts

- Each object computes its next alarm here and nowhere else. `arm()` chains every write on the one before it, so an earlier, slower `arm()` cannot overwrite a later one.
- `arm({ beforeWork: true })` runs before any work that may outlive the request: an inbound message, a vault write, an alarm step. It sets a heartbeat 30 s out, so an eviction mid-work still wakes the object.
- `retryOpenOnFailure` runs before the database opens. If opening throws, the alarm retries it. It only moves the alarm earlier.
- The alarm handler waits on one timer while the harness is active, for at most `wakeBudgetMs()`. A timer dies with the object, and the heartbeat covers that.
- The routine lifecycle has a TLA+ model in the owner's local `verify-routine-lifecycle` skill. A change to the run lifecycle in `domains/routines/routines.ts`, this file, or `openRuntime` should go through it.

## Comments

Write a comment when it states a constraint or a surprise the code cannot show. Do not write one that restates the code.
