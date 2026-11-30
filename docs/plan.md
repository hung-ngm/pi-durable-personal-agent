# Implementation plan

[SPEC.md](../SPEC.md) has the requirements. S0 to S9 are built and live in production, and the code is the record of how they work. This file covers the work left: S10, the owner's open reviews, the open decisions, and the claims that nothing has proved yet.

`git show f90fa8b:docs/plan.md` prints the last full plan for S9, with its facts, its measurements and its Live results. `refs/notes/sandbox/` (gitignored) holds the research reports and the prototype behind S9.

## Delivery

Each step lands on `main`, deploys through CI, and passes its Live check in production. A failed Prod check stops other work. S10 waits for the owner to approve its Live screenshots.

`wrangler dev` and `wrangler deploy` need Docker, because both build the sandbox image. `bun run check` does not. A step that adds a test file runs `bun scripts/test-durations.ts` again.

## Open reviews

The owner has not closed these reviews. S10 starts after the owner approves the screenshots of S9e.

- S5 (approvals) and S6 (vault).
- S9e (ports). The screenshots are in `.wrangler/verify/20261129T190147Z/`. The owner takes the Telegram screenshot, because Telegram Web is signed out in the driver's browser. The agent sent the link to Telegram at 19:25:23 UTC on 2026-11-29.

## Decisions for the steps left

S10 or an open decision rests on each decision below. Every other decision is built, and the git history has its reason.

- D13. A secret's origin list is the approval for its use, and each use writes an `audit` row before the request is sent. An approval for each use would stop unattended routines.
- D36. An approved sandbox host is an exact DNS name and stays approved until the owner removes it on the Activity page (S10). A grant that expired would ask again in the middle of each install.
- D41. `UserSandbox` stores the record of its last save. The idle save runs on the alarm of `UserSandbox`, with no caller to hand the record to. This storage bends the SPEC rule that `UserAgent` owns all state.
- D43. A preview is served on its own hostname under `PREVIEW_DOMAIN`, and never on the app's origin, where sandbox JavaScript would run with the owner's session. `sandbox_expose_port` exists only when `PREVIEW_DOMAIN` is set.
- D46. `UserSandbox.status()` never starts the container and never moves the idle alarm, so the Activity page can poll it.
- D48. When a save has failed for 6 hours, `UserSandbox` stops the container anyway. The next `sandbox_exec` reports once that the work since the last good save is lost.
- D50. The route for the preview domain exists only in the dashboard, and `wrangler.jsonc` holds no `routes` entry. An entry makes `wrangler dev` rewrite the host of every request, and it fails a deploy from any other account.
- D51. A preview link works while its session runs, for at most 24 hours. Without a limit, the holder of a link decides when the sandbox stops.

## S10. Activity page, README, deploy button

- [ ] `/activity` lists audit rows, pending approvals, routines, browser tasks, and sandbox sessions, and never a secret.
- [ ] `/activity` lists the sandbox's allowed hosts with a remove button, and its open ports. It closes a session row when `UserSandbox.status()` reports no running session (D46).
- [ ] The README covers every secret, token scope, and limit, with the limits listed below.
- [ ] Live: the Done-means walk in SPEC.md.
- [ ] Perf: the page loads in under 500 ms with 10,000 audit rows.
- [ ] Risk: the deploy button has built a Dockerfile container for Cloudflare's own Sandbox templates, but not for this repo.
  - `wrangler.jsonc` holds the owner's own `BETTER_AUTH_URL`, `EMAIL_FROM` and `PREVIEW_DOMAIN`. A deploy from the button must replace all three, or the agent offers links on a domain the new owner does not have.
  - The DNS record and the route for previews exist only in the owner's dashboard (D50), so a new owner adds both by hand.
  - `wrangler deploy` puts the Worker live before it builds the image. A failed build leaves a Worker whose sandbox tools fail.
  - The outcome of a `sandbox_expose_port` audit row holds the preview link, and a preview link opens for anyone who has it.

The Live checks of S9c and S9d left `example.com`, `postman-echo.com` and `speed.cloudflare.com` approved in production. The remove button is how the owner removes them.

### Limits the README does not state yet

S9 found these limits, and the README has none of them.

- An approved host stays approved, and it receives whatever a command sends to it. Approving `github.com` lets a command push to any repository there.
- A background command that writes during a save can leave a torn file in that save.
- `sandbox_stop` ends only the command that is running. A command already queued behind it runs before the stop.
- The `basic` instance has 4 GB of disk. A restore needs room for the restored files, and for both copies when `/workspace` is not empty. The output of a foreground command stays on that disk until the command returns.
- After a command, a save runs when the last save is over 15 minutes old, and the command waits for it. Production saved 100 MiB in about 2 s.
- A crash during a save can leave one object in R2 that nothing deletes.
- Each use of a secret writes an `audit` row, and so does each refused use. A script that calls an API in a loop adds one row for each call.
- A preview link is its hostname. A preview page that loads a script module or a font from another site, or calls that site with `fetch`, sends the link to that site in the `Origin` header.
- A visitor's request headers reach code in the sandbox, with the visitor's IP address in `cf-connecting-ip`.
- A cookie that a preview sets with `Domain=<domain>` reaches every other preview.
- Each request for a static asset is a Worker request, and a Worker that throws also breaks the page load.

## Open decisions for the owner

Each item waits for the owner, unless it says that the owner decided it.

1. The origin list as the approval (D13), or a tap for every login.
2. `send_message` reaches only the owner. Recommendation: accept it.
3. Gmail label changes and calendar edits need a wider Google scope. Recommendation: decide after a week of use.
4. A message waits while a browser task runs. Recommendation: keep it.
5. The browser worker uses GPT-6.2 Sol, the same model as chat. Recommendation: try a smaller model.
6. Tool calls in the chat. Recommendation: show the tool name and status only.
7. Syntax highlighting. Recommendation: skip it.
8. Brand fonts and colors. Recommendation: keep the shadcn defaults.
9. The chat lags one frame behind new messages. Recommendation: accept it.
10. Where previews are served (D43). The owner decided on 2026-11-30: `pidurableagent.app`, the domain added for Email Service.
11. Which hosts start out allowed (D36). Recommendation: none. The other choice approves the package registries in advance: `registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org`, and `deb.debian.org`.
12. The instance size. Recommendation: `basic`, at most about $0.03 for each hour the sandbox runs, with a stop after 10 idle minutes. `standard-1` has 1/2 vCPU and 4 GiB for about $0.07.
13. `UserSandbox` keeps the record of its last save (D41). Recommendation: accept it, and add that exception to the first rule in SPEC.md.
14. What happens when a save keeps failing (D48). Recommendation: stop the container after 6 hours and tell the owner that the work since the last good save is lost. The other choices are to keep the container running at about $0.03 an hour until a save works, or to stop at the first failure.
15. A save record that cannot be restored blocks every start. `BACKUP_NOT_FOUND` and `BACKUP_INTEGRITY` fail the same way on each try. Recommendation: start with an empty `/workspace`, tell the owner once that the saved files could not be restored, and leave the object in R2. The other choice leaves the sandbox unusable until someone edits the stored record by hand.
16. How long a preview link works (D51). Recommendation: while its session runs, for at most 24 hours. The sandbox still stops after 10 idle minutes, so a link first opened later than that shows 503. One other choice is one hour, as in the docs' example, which cuts a working session short. Another is no limit, which lets anyone with the link keep the sandbox running. The last keeps the sandbox up for an hour while a link exists, at about $0.03 for each link that nobody opens.

## Unproven

No test and no production run has shown these claims.

- An unverified Google OAuth app keeps its Gmail refresh token past 7 days.
- Exa's `/contents` cannot carry text out.
- The browser worker asks for approval before every consequential action.
- Browser tasks, routines, and approvals on GPT-6.2 Sol.
- A live view outlasts its URL's 10-minute lifetime.
- A ref names the same element after the page changes.
- A full-viewport screenshot stays under the model's image limit.
- A phone takeover accepts touch input.
- A takeover while the worker still acts.
- The mask catches a value that model-written code re-encodes.
- A Telegram reply sends 2 to 4 images as one media group.
- A filled login reaches the secure area, and the saved profile reopens it.
- Kernel's audit log drops the code of `playwright.execute`.
- `update_id` alone is a safe Telegram dedupe key.
- An approval message hit by a Telegram 429 reaches the owner.
- One-click deploy with a container.
- Telegram answers malformed HTML with a 400.
- The chat holds still in iOS Safari.
- Approving over Telegram removes the web approval card.
- `InputOTP` accepts iOS's one-time-code suggestion.
- Stop and Live view on a live Kernel browser in production.
- Linking Telegram from the Settings button in production.
- `sandbox_stop` ends a running command in production. Container tests show it locally and on the CI runner.
- An alarm that keeps retrying a failed save holds off the 30-minute inactivity timeout. No production save has failed.
- The runtime decodes a `br` response from a real origin before the mask reads it. Production showed it for `gzip`.
- A `zstd` response from a real origin gets the 502. Unit tests show it against a fake origin.
- `requests` from PyPI reaches an approved host in production. `wrangler dev` showed it.
- Three 10 MiB responses to requests with a secret, masked at once, stay under the isolate's 128 MB in production. `wrangler dev` showed it, and nobody checked whether local workerd enforces that limit.
- The 600 s limit of a request that carries a secret ends a body that never finishes. A local probe showed it on `getTcpPort().fetch`, not on the outbound `fetch`.
- The response mask keeps two `Set-Cookie` headers as two headers. A probe showed that the runtime hands them over one by one, and no kept test sends two.
- git over HTTPS sends a vault handle in a header that GitHub accepts.
- A fresh sign-in works in production since the Worker runs before the static assets (`db752ed`). Production showed an existing session only.
- The owner's session cookie stays off a request from a preview page in Safari and Firefox. Production showed it in one Chromium, and it rests on the browser's `SameSite` default.
