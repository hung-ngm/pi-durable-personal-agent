# Implementation plan

[SPEC.md](../SPEC.md) has the requirements. The code and the git history hold everything built so far. This file covers only S9 and S10. The owner's reviews of S5 (approvals) and S6 (vault) are still open.

## Delivery

Each step lands as small commits on `main`. It is done when `bun run check` passes, the push deploys through `.github/workflows/ci.yml`, and the step's Live check passes again in production. The last commit message is the handoff. A **Review** step waits for the owner to approve its Live screenshots before the push. A failed Prod check stops all other work. Set a step's new secrets with `wrangler secret put` before it deploys.

| Step | What it builds | Depends on | Review |
| --- | --- | --- | --- |
| S9 | Sandbox | Nothing | No |
| S10 | Activity page, README, deploy button | S9 | Review |

## Decisions for the steps left

| # | Decision | Rejected |
| --- | --- | --- |
| D9 | Vault values never enter the sandbox. Sandbox code sends the handle in a request header. The outbound Worker swaps in the value only for an allowlisted origin and masks that response's headers and body. | Secrets as environment variables. |
| D10 | A new sandbox host is approved through the gated tool `sandbox_allow_host`. Egress to an unknown host fails at once with 403. | Holding the request open for the owner. |
| D11 | Sandbox files persist by `DirectoryBackup` of `/workspace` to R2. Snapshots expire after 30 days and miss new images. | Snapshots alone. |
| D12 | `openSecret(name, sink)` is the only decrypt-for-use function. Its callers are browser `fill_from_vault`, the sandbox header swap, and the localhost dev tool. The guard enforces the list. | Substituting handles in every tool argument. |
| D13 | The allowlist is the approval. The header swap writes its own `audit` row. | Approving each use. |
| D14 | One allowlist per secret, of exact `https` origins. The sandbox compares the request origin. | Host suffix matching. |

## Facts

- Write app tables through `openDb` in `src/agent/db.ts`. A new table is a new entry in `MIGRATIONS`. Production is at version 5. S9 adds `sandbox_sessions` and `sandbox_hosts`.
- Each tool declares `modes` and `risk` in its `appTool(...)` call in `src/agent/tools/`. The typecheck refuses a tool without `risk`. `"approve"` gates it on the owner, `"audit"` only records it, and `"none"` does neither. No tool body writes audit rows. Pi reruns an interrupted tool only when it is `replay: "safe"`.
- Owner routes live in the `ROUTES` table in `src/worker.ts`: a method and a `URLPattern`, with ids in the path. The table answers 404 and 405. Every error is JSON `{ error }` through `errorResponse`. A route that reads a body wraps its handler in `withJson`, which answers 400 for a body that is not a JSON object. One Origin check covers every write and the chat socket. A write that is not idempotent by itself takes an `Idempotency-Key` header. URLPattern compiles groups with the regex `v` flag, so escape `-` inside a character class.
- `openSecret` lives in `src/agent/vault/vault.ts`. The outbound Worker runs outside the Durable Object and builds its mask with `compileMask`. `canonicalOrigin` in `src/agent/vault/parse.ts` is the D14 origin rule.
- `dev_risky_echo` and `dev_vault_echo` exist only on localhost.
- Run the shadcn CLI as `bunx shadcn@4.23.1`. A web test that touches DOM globals lives in `test/web/`.
- Telegram and Kernel cannot reach `wrangler dev`, so their checks run in production. Read Perf numbers from Workers Logs, not `wrangler tail`.

## S9. Sandbox

- [ ] Files: `src/sandbox/`, `src/agent/tools/sandbox.ts`, `wrangler.jsonc`, `package.json` (`@cloudflare/sandbox@1.0.3`), plus entries in `db.ts` and `scripts/guard.ts`.
- [ ] Change: one sandbox per owner, with exec, read, write, and expose port. Backup and restore (D11). Egress (D9, D10). No model key in the image, environment, or outbound path.
- [ ] Unit: a blocked host returns 403. `sandbox_allow_host` waits for approval. A header handle is swapped only for an allowlisted origin. An echoed swapped header comes back as the handle. The container environment holds no secret.
- [ ] Live: write a file, stop and start the sandbox, and read it back. `env` shows no key, and `curl` to an unlisted host gets 403.
- [ ] Perf: cold start and restore of a 100 MB workspace.
- [ ] Risk: the tests read `.wrangler.test.json` with containers off, so a test that starts the sandbox needs its own Vitest project on `wrangler.jsonc`, and a CI job with Docker.

## S10. Activity page, README, deploy button

- [ ] Files: `web/src/activity/`, new `components/ui` parts, `README.md`, `package.json` (`cloudflare.bindings` descriptions).
- [ ] Change: `/activity` lists audit rows, pending approvals, routines, browser tasks, and sandbox sessions. The README covers every secret, the token scopes, and the limits.
- [ ] Unit: the activity endpoint returns each list and never a secret value.
- [ ] Live: the Done-means walk in SPEC.md.
- [ ] Perf: the page loads in under 500 ms with 10,000 audit rows. First-load JS stays under 150 kB gzipped and CSS under 25 kB.
- [ ] Risk: the deploy button cannot build the container image. Plan a one-click core deploy plus `bun run deploy:sandbox`.

## Open decisions for the owner

1. The allowlist as the approval (D13), or a tap for every login.
2. `send_message` reaches only the owner on Telegram. Recommendation: accept it.
3. Gmail label changes and calendar edits need a wider scope and a relink. Recommendation: decide after a week of use.
4. A message waits while a browser task runs. Recommendation: keep it and measure task lengths.
5. `BROWSER_MODEL` defaults to `MODEL`. Recommendation: try a smaller model.
6. Tool calls in the chat. Recommendation: show the tool name and status only.
7. Syntax highlighting with Shiki. Recommendation: skip for now.
8. Brand fonts and colors. Recommendation: keep the shadcn defaults.
9. Message Scroller follows one frame late at the bottom, with gaps of up to 23 px. Recommendation: accept it.

## Unproven

- An unverified OAuth app keeps its Gmail refresh token past 7 days.
- Exa's `/contents` cannot carry text out.
- The browser worker calls `request_approval` before every consequential action.
- A live view survives its URL's 10-minute lifetime.
- A ref names the same element after the page changes.
- A full-viewport screenshot stays under the provider's image limit.
- A phone takeover accepts touch input.
- A takeover while the worker still acts.
- The mask stops a value that model-written code re-encodes.
- A Telegram reply sends 2 to 4 images as one media group.
- A filled login reaches the secure area, and the saved profile reopens it.
- Kernel's audit log drops the `code` of `playwright.execute`.
- `update_id` alone is a safe dedupe key.
- An approval message hit by a Telegram 429 reaches the owner. S10 should retry it.
- One-click deploy with a container (S10).
- The outbound Worker masks a streamed body without buffering (S9).
- Telegram answers malformed HTML with a 400.
- The chat holds still in iOS Safari.
- Approving over Telegram removes the web approval card.
- `InputOTP` accepts iOS's one-time-code suggestion.
- Stop and Live view through `POST /api/browser/tasks/:id/{stop,live-view}` on a live Kernel browser in production. Tests and a prod 405 cover the routes.
- A production `POST /api/telegram/link-codes` from the Settings button. Tested on `wrangler dev` and covered by a prod 405.
