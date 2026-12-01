# Implementation plan

[SPEC.md](../SPEC.md) has the requirements. S0 to S9 are built and live in production, and the code is the record of how they work. S10 is the one step left. It has seven units. Build them in order, and finish each unit's check before you start the next one.

## S10. Activity page, README, deploy button

### Decisions

- **One read, one cursor.** `GET /api/activity` returns the whole page: the newest 50 audit rows, the routines, the last 20 browser tasks, and the sandbox's sessions, hosts and ports. `GET /api/activity/audit?before=<cursor>` returns each older page of 50. The page polls the first route every 5 s, as Memory does.
- **Approvals stay on the chat socket.** The `state` frame already reaches every page, because `ChatPage` is always mounted. The Activity page reads `chat`'s approvals and renders the existing `Approval` component. No HTTP route decides an approval.
- **Routines move, they are not copied.** `RoutineList` moves from Memory to Activity, and `MemoryResponse` loses `routines`.
- **Keyset paging, no page numbers, no virtual list.** The cursor is the last row's `(started_at, key)`. A page costs the same at 10,000 rows as at 100.
- **The contract carries no secret field.** A port has no token. A browser task has no live view URL. Audit text passes two filters on the way out: `deps.mask`, and a filter that replaces a preview link's 40-hex token.
- **Reading the page reconciles sandbox sessions.** `UserSandbox.status()` does not start the container, so a poll is cheap. If `status()` throws, the stored rows are returned unchanged.
- **Not in S10.** A pause or resume button for routines, a close button for ports, audit trimming, a confirm dialog on **Remove**, and any new shadcn component. A routine button changes `user-agent.ts` routine methods, and that needs a `verify-routine-lifecycle` run.

### Contract

`packages/contracts/src/activity.ts`, exported from `index.ts`:

```ts
export type AuditStatus = "started" | "succeeded" | "failed" | "blocked" | "outcome_unknown";
export type AuditEntry = {
	key: string;
	action: string;
	detail: string; // at most 2,000 characters
	status: AuditStatus;
	outcome: string | null;
	startedAt: number;
	endedAt: number | null;
};
export type AuditPage = { rows: AuditEntry[]; next: string | null };
export type BrowserTaskSummary = {
	id: string;
	title: string;
	status: "running" | "success" | "failure" | "error" | "cancelled";
	domains: string[];
	startedAt: number;
	completedAt: number | null;
	message: string | null;
};
export type SandboxSession = { id: string; startedAt: number; endedAt: number | null };
export type SandboxHost = { host: string; approvedAt: number };
export type SandboxPort = { port: number; createdAt: number };
export type Activity = {
	audit: AuditPage;
	routines: Routine[];
	browserTasks: BrowserTaskSummary[];
	sandbox: { sessions: SandboxSession[]; hosts: SandboxHost[]; ports: SandboxPort[] };
};
```

`core/effects.ts` imports `AuditStatus` from the contract and drops its own copy.

### U1. Audit paging

- [x] Add `0012_audit_page.sql`. It drops `audit_started` and creates `audit_page ON audit (started_at DESC, key DESC)`.
- [x] Replace `auditRows` in `core/effects.ts` with `auditPage(db, before: AuditCursor | undefined, limit): Promise<{ rows: AuditRow[]; more: boolean }>`. It selects `substr(detail, 1, 2000)`, filters with `(started_at, key) < (?, ?)`, orders by both columns descending, and fetches `limit + 1` rows to learn `more`. Move the tests that call `auditRows` to `auditPage`.
- [x] `AuditCursor` is `{ startedAt: number; key: string }`. `parseAuditCursor` and `auditCursor` turn it to and from base64url JSON. Only the HTTP route parses a cursor.
- [x] Check: `test/integration/activity-load.test.ts` seeds 10,000 rows with `state.storage.sql.exec`, as `routines-load.test.ts` does. It walks every page and asserts 10,000 distinct keys in order, with rows that share a `started_at`. It asserts that `EXPLAIN QUERY PLAN` names `audit_page` and has no `USE TEMP B-TREE`.

### U2. Sandbox stores

- [ ] `hosts.ts`: `listHosts(db): Promise<SandboxHost[]>` and `removeHost(db, host: Host): Promise<boolean>`.
- [ ] `ports.ts`: `openPorts(db, now): Promise<SandboxPort[]>` with the same join and `LINK_MS` filter as `previewTarget`, and no token column. `hidePreviewTokens(text, previewDomain)` replaces `<40 hex>.<previewDomain>` with `<link>.<previewDomain>`.
- [ ] `sessions.ts`: `listSessions(db, limit): Promise<SandboxSession[]>`, newest first. `reconcileSessions(db, live: Session | null, now)` calls `closeSessions` for `null` and `recordSession` otherwise.
- [ ] Export all six from `domains/sandbox/index.ts`.
- [ ] Check: after `removeHost`, `egress()` refuses a request to that host, and the sandbox prompt section no longer lists it. After `reconcileSessions(db, null, now)`, the open row has `ended_at` and `openPorts` is empty. A second call changes nothing.

### U3. Agent read and routes

- [ ] `src/agent/activity.ts` holds `readActivity(deps, live: Session | null | "unknown", now): Promise<Activity>`. It reconciles unless `live` is `"unknown"`, then reads the five lists in one `Promise.all`. It applies `deps.mask` and `hidePreviewTokens` to `detail`, `outcome` and a browser task's `message`.
- [ ] `browser/tasks.ts`: map `listTasks` rows to `BrowserTaskSummary` and export it from the domain index.
- [ ] `UserAgent`: `activity()`, `auditPage(before: AuditCursor)`, and `removeSandboxHost(host: Host)`. `activity()` calls `this.sandbox().status()` and passes `"unknown"` if it throws. `routines()` is deleted in U4.
- [ ] `src/http/routes/activity.ts`, added to `ROUTES`: `GET /api/activity`, `GET /api/activity/audit` which answers 400 for a cursor that does not parse, and `DELETE /api/sandbox/hosts/:host` which runs `parseHost`, then answers 204 or 404.
- [ ] Check, in `test/integration/activity.test.ts`:
  - A 401 without a session, and a 403 for a cross-origin `DELETE`.
  - `sandboxSession(null)` closes a seeded open session, and the reply shows it closed with no ports.
  - Add a vault note, expose a port, and finish a browser task whose message repeats the note's value. The body of `GET /api/activity` then holds neither the value, nor the port's token, nor the fake Kernel's live view URL.
  - `activity-load.test.ts` prints the wall time of `agent.activity()` at 10,000 rows and at 100,000 rows, five runs each.

### U4. The page

- [ ] `web/src/lib/router.tsx`, `app.tsx` and `shell/header.tsx`: add the `activity` page at `/activity`, lazy loaded, with a nav entry.
- [ ] `web/src/lib/api.ts`: `useActivity()` with `pollMs: 5000`, `loadAudit(cursor)` and `removeSandboxHost(host)`.
- [ ] `web/src/activity/page.tsx`: `ActivityPage` owns the query, the error string and the older audit pages. `ActivitySections({ data, approvals, older, onLoadOlder, onChanged })` is pure, so `pages.test.ts` can render it. The sections, top to bottom: **Pending approvals**, **Routines**, **Browser tasks**, **Sandbox**, **Audit log**.
- [ ] Older audit pages live in page state. The rendered list is the polled head, then each older row whose key is not in the head.
- [ ] `activity/audit.tsx`: a `Table` with **When**, **Action**, **Status** as a `Badge`, and **Detail**. The detail cell shows one line and opens a `Collapsible` with the full detail and the outcome in a `CodeBlock`. **Load older** shows while `next` is not `null`.
- [ ] `activity/sandbox.tsx`: sessions, hosts and ports as `ItemGroup` lists. Each host has a ghost **Remove** button that uses `useBusy()`.
- [ ] `activity/browser-tasks.tsx`: `Item` rows with a status `Badge`, the domains, and the message.
- [ ] Move `memory/routines.tsx` to `activity/routines.tsx`. Remove `routines` from `MemoryResponse`, `GET /api/memory`, `MemorySections` and `UserAgent.routines()`. Update `test/integration/memory.test.ts`, `pages.test.ts`, and the `verify-personal-agent` features `memory.md` and `routines.md`.
- [ ] Use only installed components. Every status is a `Badge`. Every empty list is an `Empty` with an `EmptyHeader`. Use no raw colors.
- [ ] Check: `pages.test.ts` renders `ActivitySections` with every list empty and with every list full. `shell.test.ts` parses `/activity`. `bun run check` passes.

### U5. Live and Perf

- [ ] Live, local then production, with the `verify-personal-agent` skill: open `/activity`, approve one action from it, press **Load older**, and stop the sandbox from chat to watch its session row close.
- [ ] Live, production: the owner removes `example.com`, `postman-echo.com` and `speed.cloudflare.com` with **Remove**. A sandbox request to `example.com` then asks for approval again.
- [ ] Perf: the page loads in under 500 ms with 10,000 audit rows. Measure on local `wrangler dev` seeded with 10,000 rows, from navigation start to the first audit row in the DOM, five loads, and report the median and the spread. The U3 timings at 10,000 and 100,000 rows must agree within that spread. If they do not, the query is scanning, and the number does not count.
- [ ] Live: the Done-means walk in SPEC.md.
- [ ] Review: the owner approves the Live screenshots.

### U6. README

- [ ] The README covers every secret, token scope, and limit. The limits include these three: the audit log is never trimmed, a preview link's token is hidden on `/activity`, and removing a host does not stop a request that is already open.

### U7. Deploy button

- [ ] Risk: the deploy button has built a Dockerfile container for Cloudflare's own Sandbox templates, but not for this repo. `wrangler.jsonc` holds the owner's own `BETTER_AUTH_URL`, `EMAIL_FROM` and `PREVIEW_DOMAIN`. A deploy from the button must replace all three, or the agent offers links on a domain the new owner does not have.
- [ ] Check: a deploy from the button into a second Cloudflare account signs in and exposes a port on that account's own domain.
