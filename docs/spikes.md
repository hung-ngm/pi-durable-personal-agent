# S1 spike results

Both spikes passed, so the build continues to S2. All numbers below come from `wrangler dev` 4.168.0 on macOS with Docker 29.9.3, not from a deployed Worker.

Rerun with:

```bash
bun run spike:kernel
```

```bash
bun run spike:sandbox
```

Each script starts `wrangler dev` with `test/e2e/wrangler.spike.jsonc` on a free port, calls the spike Durable Object, prints the result, and stops the server.

## Kernel CDP from a Durable Object

`SpikeAgent` creates a headless Kernel browser, opens `cdp_ws_url`, creates a target for `https://example.com`, attaches, and reads `document.title`. It then reads the title a second time through Kernel's HTTPS `playwright.execute` and deletes the browser.

Result: both reads return `Example Domain` with both socket methods, `fetch` with an `Upgrade` header and `new WebSocket(url)`. Six runs, three per method:

| Step | Range (ms) | Notes |
|---|---|---|
| `browsers.create` | 269 to 2956 | Slow only on the first call of each process (1223 to 2956), so connection setup dominates. Later calls take about 270. |
| Open the CDP socket | 1200 to 1574 | Same for both methods. |
| First CDP response (`Browser.getVersion`) | 230 to 300 | Baseline for S8. |
| Create target, attach, read title | 702 to 943 | Includes the page load. |
| `playwright.execute` (goto and title) | 1612 to 2499 | Includes the page load. Baseline for S8 action round trips. |
| `browsers.deleteByID` | 257 to 1196 | |

Settled:

- D8 holds. `playwright.execute` works from a DO, so structured browser actions can run over HTTPS without holding a socket open.
- Vault autofill can use a short-lived CDP socket. Opening one takes about 1.2 s and both methods work, so S8 picks the method by API fit and not by availability.
- The SDK bundles under wrangler 4.168 with no resolution error from its optional `@aws-sdk/client-sts` peer.

Still unproven: CDP on port 8443 from a deployed Worker. This run used local workerd, which does not apply Cloudflare's outbound port rules.

## Sandbox `echo ok` from a Durable Object

`SpikeAgent` calls `Sandbox.exec(["echo", "ok"])` over DO RPC, which is the same path a tool call will take. `Sandbox` starts its container from `src/sandbox/Dockerfile` with `enableInternet: false`. Each run uses a fresh sandbox name, so the first call is a cold start.

Result: `ok` with exit code 0 on all three runs.

| Step | Samples (ms) |
|---|---|
| Cold start and first exec | 499, 499, 483 |
| Warm exec | 55, 62, 56 |

Settled:

- Containers run under `wrangler dev` on this machine.
- The `docker.io/cloudflare/sandbox:1.0.3` shim tag exists and matches `@cloudflare/sandbox@1.0.3`.
- A D1 binding with no `database_id` is accepted by `wrangler dev`.

## Found along the way

- `@cloudflare/vitest-pool-workers@0.23.0` cannot load `wrangler.jsonc`. It bundles wrangler 4.124, which rejects `scheduling_policy: "durable_object"`. Tests use `@cloudflare/vitest-plugin@1.9.2`, whose miniflare (`5.20261123.1`) matches wrangler 4.168. This settles open decision 3 in `docs/plan.md`.
- The vitest plugin builds the sandbox image at test start, so `bun run test` needs Docker running. Containers may therefore work inside vitest, which the S9 plan assumed they would not. S9 should try that before writing a fake `exec`.
