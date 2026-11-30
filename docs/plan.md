# Implementation plan

[SPEC.md](../SPEC.md) has the requirements. S0 to S9 are built and live in production, and the code is the record of how they work. S10 is the one step left.

`git show 4dd74eb:docs/plan.md` prints the open decisions, the unproven claims, and the limits that S9 found.

## S10. Activity page, README, deploy button

- [ ] `/activity` lists audit rows, pending approvals, routines, browser tasks, and sandbox sessions, and never a secret.
- [ ] `/activity` lists the sandbox's allowed hosts with a remove button, and its open ports. It closes a session row when `UserSandbox.status()` reports no running session. The Live checks of S9 left `example.com`, `postman-echo.com` and `speed.cloudflare.com` approved in production, and the owner removes them with that button.
- [ ] The README covers every secret, token scope, and limit.
- [ ] Live: the Done-means walk in SPEC.md.
- [ ] Perf: the page loads in under 500 ms with 10,000 audit rows.
- [ ] Review: the owner approves the Live screenshots.
- [ ] Risk: the deploy button has built a Dockerfile container for Cloudflare's own Sandbox templates, but not for this repo. `wrangler.jsonc` holds the owner's own `BETTER_AUTH_URL`, `EMAIL_FROM` and `PREVIEW_DOMAIN`. A deploy from the button must replace all three, or the agent offers links on a domain the new owner does not have.
