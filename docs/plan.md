# Implementation plan

[SPEC.md](../SPEC.md) has the requirements. S0 to S9 are built and live in production, and the code is the record of how they work. S10 is the one step left. Its Activity page, README and deploy button are built. The button's check remains.

## S10. Activity page, README, deploy button

### U7. Deploy button

- [ ] Risk: the button's docs do not list containers among the resources it provisions. Only the Check shows whether Workers Builds builds `src/container/Dockerfile`.
- [ ] Check: a deploy from the button into a second Cloudflare account signs in and exposes a port on that account's own domain.
