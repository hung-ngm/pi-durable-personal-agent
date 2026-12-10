# Implementation plan

[SPEC.md](../SPEC.md) has the requirements. S0 to S9 are built and live in production, and the code is the record of how they work. S10 is the one step left. Its Activity page and README are built. One unit remains.

## S10. Activity page, README, deploy button

### U7. Deploy button

- [ ] Risk: the deploy button has built a Dockerfile container for Cloudflare's own Sandbox templates, but not for this repo. `wrangler.jsonc` holds the owner's own `BETTER_AUTH_URL`, `EMAIL_FROM` and `PREVIEW_DOMAIN`. A deploy from the button must replace all three, or the agent offers links on a domain the new owner does not have.
- [ ] Check: a deploy from the button into a second Cloudflare account signs in and exposes a port on that account's own domain.
