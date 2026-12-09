# Implementation plan

[SPEC.md](../SPEC.md) has the requirements. S0 to S9 are built and live in production, and the code is the record of how they work. S10 is the one step left. Its agent read and routes are built. Four units remain. Build them in order, and finish each unit's check before you start the next one.

## S10. Activity page, README, deploy button

### Decisions

- **Approvals stay on the chat socket.** The `state` frame already reaches every page, because `ChatPage` is always mounted. The Activity page reads `chat`'s approvals and renders the existing `Approval` component. No HTTP route decides an approval.
- **Routines move, they are not copied.** `RoutineList` moves from Memory to Activity, and `MemoryResponse` loses `routines`.
- **Keyset paging, no page numbers, no virtual list.** The page passes `audit.next` back as `?before=` and never reads inside it.
- **Not in S10.** A pause or resume button for routines, a close button for ports, audit trimming, a confirm dialog on **Remove**, and any new shadcn component. A routine button changes `user-agent.ts` routine methods, and that needs a `verify-routine-lifecycle` run.

### U4. The page

- [x] `web/src/lib/router.tsx`, `app.tsx` and `shell/header.tsx`: add the `activity` page at `/activity`, lazy loaded, with a nav entry.
- [x] `web/src/lib/api.ts`: `useActivity()` with `pollMs: 5000`, `loadAudit(cursor)` and `removeSandboxHost(host)`.
- [x] `web/src/activity/page.tsx`: `ActivityPage` owns the query, the error string and the older audit pages. `ActivitySections({ data, approvals, older, onLoadOlder, onChanged })` is pure, so `pages.test.ts` can render it. The sections, top to bottom: **Pending approvals**, **Routines**, **Browser tasks**, **Sandbox**, **Audit log**.
- [x] Older audit pages live in page state. The rendered list is the polled head, then each older row whose key is not in the head.
- [x] `activity/audit.tsx`: a `Table` with **When**, **Action**, **Status** as a `Badge`, and **Detail**. The detail cell shows one line and opens a `Collapsible` with the full detail and the outcome in a `CodeBlock`. **Load older** shows while `next` is not `null`.
- [x] `activity/sandbox.tsx`: sessions, hosts and ports as `ItemGroup` lists. Each host has a ghost **Remove** button that uses `useBusy()`.
- [x] `activity/browser-tasks.tsx`: `Item` rows with a status `Badge`, the domains, and the message.
- [x] Move `memory/routines.tsx` to `activity/routines.tsx`. Remove `routines` from `MemoryResponse`, `GET /api/memory`, `MemorySections` and `UserAgent.routines()`. Update `test/integration/memory.test.ts`, `pages.test.ts`, and the `verify-personal-agent` features `memory.md` and `routines.md`.
- [x] Use only installed components. Every status is a `Badge`. Every empty list is an `Empty` with an `EmptyHeader`. Use no raw colors.
- [x] Check: `pages.test.ts` renders `ActivitySections` with every list empty and with every list full. `shell.test.ts` parses `/activity`. `bun run check` passes.

### U5. Live and Perf

- [x] Live, local then production, with the `verify-personal-agent` skill: open `/activity`, approve one action from it, press **Load older**, and stop the sandbox from chat to watch its session row close.
- [x] Live, production: the owner removes `example.com`, `postman-echo.com` and `speed.cloudflare.com` with **Remove**. A sandbox request to `example.com` then asks for approval again.
- [x] Perf: the page loads in under 500 ms with 10,000 audit rows. Measure on local `wrangler dev` seeded with 10,000 rows, from navigation start to the first audit row in the DOM, five loads, and report the median and the spread. The `activity-load.test.ts` timings at 10,000 and 100,000 rows must agree within that spread. If they do not, the query is scanning, and the number does not count.
- [ ] Live: the Done-means walk in SPEC.md.
- [ ] Review: the owner approves the Live screenshots.

### U6. README

- [ ] The README covers every secret, token scope, and limit. The limits include these three: the audit log is never trimmed, a preview link's token is hidden on `/activity`, and removing a host does not stop a request that is already open.

### U7. Deploy button

- [ ] Risk: the deploy button has built a Dockerfile container for Cloudflare's own Sandbox templates, but not for this repo. `wrangler.jsonc` holds the owner's own `BETTER_AUTH_URL`, `EMAIL_FROM` and `PREVIEW_DOMAIN`. A deploy from the button must replace all three, or the agent offers links on a domain the new owner does not have.
- [ ] Check: a deploy from the button into a second Cloudflare account signs in and exposes a port on that account's own domain.
