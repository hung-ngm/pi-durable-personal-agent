# Implementation plan

[SPEC.md](../SPEC.md) has the requirements. S0 to S9 are built and live in production, and the code is the record of how they work. S10 is the one step left. Its Activity page is built. Two units remain. Build them in order, and finish each unit's check before you start the next one.

## S10. Activity page, README, deploy button

### U6. README

- [ ] The README covers every secret, token scope, and limit. The limits include these three: the audit log is never trimmed, a preview link's token is hidden on `/activity`, and removing a host does not stop a request that is already open.

### U7. Deploy button

- [ ] Risk: the deploy button has built a Dockerfile container for Cloudflare's own Sandbox templates, but not for this repo. `wrangler.jsonc` holds the owner's own `BETTER_AUTH_URL`, `EMAIL_FROM` and `PREVIEW_DOMAIN`. A deploy from the button must replace all three, or the agent offers links on a domain the new owner does not have.
- [ ] Check: a deploy from the button into a second Cloudflare account signs in and exposes a port on that account's own domain.
