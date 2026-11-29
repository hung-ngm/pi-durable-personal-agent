# Implementation plan

[SPEC.md](../SPEC.md) has the requirements. This file covers the steps left: S9 in five parts, then S10. The owner's reviews of S5 (approvals) and S6 (vault) are still open.

`refs/notes/sandbox/` (gitignored) holds the evidence behind S9: three research reports, and a throwaway prototype with its results in `prototype/RESULTS.md`.

## Delivery

Each step lands on `main`, deploys through CI, and passes its Live check in production. A failed Prod check stops other work. S9e and S10 wait for the owner to approve their Live screenshots.

From S9a on, `wrangler dev` and `wrangler deploy` need Docker, because both build the sandbox image. `bun run check` does not. A step that adds a test file runs `bun scripts/test-durations.ts` again.

## Order of work

| Step | What it builds | Depends on | Review |
| --- | --- | --- | --- |
| S9a | The container and commands | Nothing | No |
| S9b | A workspace that survives a stop | S9a | No |
| S9c | The egress allowlist and host approval | S9b | No |
| S9d | The vault header swap and the response mask | S9c | No |
| S9e | Ports | S9c | Review |
| S10 | Activity page, README, deploy button | S9d | Review |

S9b and S9c both edit the start sequence in `src/sandbox/user-sandbox.ts`, so S9c waits for S9b. S9d and S9e do not depend on each other. S9 touches no file under `web/`.

## How the sandbox works

```text
web, Telegram ─> Worker ─> UserAgent ───── exec, read, write, stop ────> UserSandbox ─> container
                           (all owner state)                             (one per owner)  /workspace
                               ^                                                           │
                               └── egress(request) ── SandboxEgress <── every HTTP and HTTPS request
                                                      DirectoryBackupGateway <── save, restore ──> R2
```

- `UserSandbox` (`src/sandbox/`) is a Durable Object named by the owner's user id. It owns the container, the start sequence, the command queue, the saves, and the idle alarm. It stores only the record of its last save and the error of a save that is failing.
- `UserAgent` owns everything the owner can see: the tools (`src/agent/tools/sandbox.ts`), and in `src/agent/sandbox/` the allowed hosts, the egress decision, the header swap, the mask, the session history, and the preview tokens.
- `SandboxEgress` (`src/sandbox/egress.ts`) is a `WorkerEntrypoint`. It forwards each request from the container to `UserAgent.egress()` and holds no policy.

The container starts with no Internet access. `UserSandbox` runs this start sequence, and every step can run twice:

1. `container.start({ image: container.images.sandbox, instance: "basic", enableInternet: false })`, with no `env`.
2. `backups.intercept()` (S9b). It must come before step 3, or every save fails with `BACKUP_TRANSFER`.
3. `interceptAllOutboundHttp(egress)` and `interceptOutboundHttps("*", egress)`, where `egress` is `ctx.exports.SandboxEgress({ props: { ownerId } })` (S9c).
4. The trust script waits for `/etc/cloudflare/certs/cloudflare-containers-ca.crt`, keeps one copy of the image's bundle, and writes that copy plus the CA to `/etc/ssl/certs/ca-certificates.crt` (S9c). A second run writes the same file. It also copies the CA to `/usr/local/share/ca-certificates/`, so a later `update-ca-certificates` keeps it (S9d).
5. `backups.restore(record)` when a save exists, otherwise `mkdir -p /workspace` (S9b).
6. Write `/run/sandbox/session` with a new session id and the start time.
7. `setInactivityTimeout()` with 30 minutes.

A new `UserSandbox` instance that finds the container running repeats steps 2, 3 and 7, then reads the marker from step 6. A missing marker means the start did not finish, so that call runs steps 2 to 6 again. Steps 2 and 3 are safe there, because no save runs without the marker and a restore runs only inside the start.

## Decisions for the steps left

D9 to D14 are from earlier commits. D33 to D45 are the sandbox design. D46 to D48 come from the review of S9a, and D49 from the review of S9c.

| # | Decision | Why | Rejected |
| --- | --- | --- | --- |
| D9 | Vault values never enter the sandbox. Sandbox code sends the handle in an `https` request header. `UserAgent` swaps in the value only for an origin on that secret's list, and masks the headers and body of that response. | A host that echoes headers would otherwise put the value in stdout, `/workspace`, and the R2 save. | Secrets as sandbox environment variables. |
| D10 | The owner approves each new sandbox host through the gated tool `sandbox_allow_host`. A request to an unapproved host fails at once with 403, and the agent runs the command again after the approval. | One approval mechanism, the one S5 built. | Holding the request open until the owner answers. The prototype held one for 150 s, but a restart loses a held request and the command's own time limit ends first. |
| D11 | Sandbox files persist by `DirectoryBackup` of `/workspace` to R2, under `sandbox/<ownerId>/` in `FILES`. | Disk is wiped at every stop. The container needs no Internet access and no R2 key for it. | Container snapshots, which expire after 30 days and belong to one image version. An R2 mount, which needs S3 keys and is not a POSIX filesystem. |
| D12 | `openSecret` is the only function that decrypts a secret for use. S9d adds one caller, `src/agent/sandbox/egress.ts`. | A handle swapped into any tool argument would let an injected call carry a secret out. | Swapping `{{vault:name}}` in every tool argument. |
| D13 | A secret's origin list is the approval for its use. Each use writes an `audit` row before the request is sent. | An approval per use would stop unattended routines. | A tap for every use. |
| D14 | Each secret allows a list of exact `https` origins. The sandbox compares the origin of the request. | One rule for the browser and the sandbox. | Host suffix matching. |
| D33 | A separate `UserSandbox` Durable Object owns the container. | A container runs while its Durable Object is active, and `UserAgent` is active on every message and alarm. `UserSandbox` also gets its own alarm, so the alarm path of `UserAgent`, which the routine lifecycle model covers, does not change. | The container on `UserAgent`. |
| D34 | `UserAgent` makes the egress decision. `SandboxEgress` only forwards. | The allowed hosts, the vault, the mask and the audit log are in one object, and a newly approved host works on the next request. The prototype measured no deadlock while `UserAgent` waits on the command. | Policy passed to the entrypoint as props, which needs a new registration on each change and a second mask outside `UserAgent`. |
| D35 | One catch-all intercept with Internet access off. | An intercept cannot be removed while the container runs, and a container allows 64 host entries. The platform drops traffic that is not HTTP or HTTPS. | One intercept per approved host. |
| D36 | An approved host is an exact DNS name and stays approved. One approval covers up to five names. The owner removes a name on the Activity page (S10). | SPEC asks before a new host. A grant that ended with the 30-minute approval window would ask again in the middle of each install. | Wildcards. Grants that expire. Registries approved in advance (open decision 11). |
| D37 | Only a `note` secret of 8 or more printable ASCII characters, with no space at either end, goes into a header, and only over `https`. `UserAgent` sends every sandbox request with `redirect: "manual"`. | A header value is ASCII. A login holds two values. The mask skips a value under `MIN_SECRET_LENGTH`, so an echo of a shorter one would reach the sandbox. A header drops the spaces at its ends (the Fetch standard), so an origin would repeat a shorter value than the one the mask knows. A followed redirect would carry the header to another origin. | Rebuilding a Basic auth header. Swapping in a URL or a body. |
| D38 | `UserAgent` reads the whole response to a request that carried a secret, up to 10 MiB, and masks it before one byte returns. A larger response fails with 502. Every other response streams through unchanged. | The mask is a pure function over whole text since `dd1e371`. Only a response to a request that carried the value can repeat it. The prototype masked 20 MiB in 14 to 24 ms. | A streaming mask with a carry-over window. Masking every response, which buffers every download. |
| D39 | `UserSandbox` saves the workspace when the sandbox has been idle for 10 minutes, when `sandbox_stop` runs, and after a command when the last save is over 15 minutes old. It restores on start. | Nothing wakes a Durable Object when its container stops, so the save must come first. A save cost 1.8 s per 100 MiB locally. | A save after every command. A save only at idle, which loses hours of work when the platform stops the container. |
| D40 | The session marker is a file in the container, `/run/sandbox/session`, written last in the start sequence. | `/run` is memory, so the marker ends with the instance and cannot disagree with it. A start that died before the restore is finished by the next call, and never saves an empty workspace over the last save. | A `ready` flag in Durable Object storage. |
| D41 | `UserSandbox` stores one value: the record of its last save, the older records it still has to delete, and the error of a save that is failing. | The idle save runs on the alarm of `UserSandbox` with no caller to hand the record to. A lost callback to `UserAgent` would lose the save. This bends the SPEC rule that `UserAgent` owns all state (open decision 13). | `UserAgent` drives the idle save from its own alarm. |
| D42 | One command at a time. `exec`, `write` and a save share one queue. `read`, `status` and preview requests skip it. `stop` ends the running command first, then joins the queue (D47). | A save is consistent only when no process writes to the directory, and the backup allows one operation at a time. | Commands in parallel with a lock around the save. |
| D43 | A preview is served on its own hostname, `<token>.<PREVIEW_DOMAIN>`. `sandbox_expose_port` exists only when `PREVIEW_DOMAIN` is set. | SPEC says no model HTML reaches the web page. A preview on the app's origin would run sandbox JavaScript with the owner's session. | A path on the app's origin. A path with `Content-Security-Policy: sandbox`, which breaks absolute asset paths and drops the session cookie on every asset. |
| D44 | The tools and the egress decision are tested in the default pool against a fake `Sandbox`, with no Docker. The container is tested in its own Vitest config with Docker. | The prototype drove a real container from `@cloudflare/vitest-plugin` 1.9.2. With containers on, every test file builds the image first, which cost 7.6 s per shard (`a2101cf`). | A fake only. Containers on for every test. |
| D45 | Nothing secret goes into the image, the `start()` options, or a command's environment. A command gets `HOME=/root`, `NODE_EXTRA_CA_CERTS`, and `REQUESTS_CA_BUNDLE` and `SSL_CERT_FILE` set to the system bundle, and runs in `/workspace`. S9d added the last two: `requests` installed from PyPI reads its own CA list and failed with `CERTIFICATE_VERIFY_FAILED` without them. | Locally a command inherits the whole environment of PID 1, though the docs say production passes only `PATH`. | Trusting the documented behaviour. |
| D46 | The idle clock starts when a call ends. The end of `exec`, `read` and `write` sets the alarm 10 minutes ahead. The alarm does nothing while a call is in flight, and it never starts the container. `status` never moves it. | An alarm set when a call starts would save and stop a 600 s command the moment it ends. S10 polls `status`, and a poll that moved the alarm would keep the sandbox running without end. | Setting the alarm when a call starts. Idle time kept in a stored field. |
| D47 | `stop` ends the running foreground command with signal 15, then saves and calls `destroy()` as one unit in the queue. The idle alarm runs the same unit. | Since S9a, `stop` skips the queue so that it can end a runaway command. A save is consistent only inside the queue (D42). `timeout` passes signal 15 on to the command, and its `--kill-after` still applies. | A stop that waits behind the command for up to 600 s. A save outside the queue. Signal 9, which kills `timeout` and leaves the command running. |
| D48 | When a save has failed for 6 hours, `UserSandbox` stops the container anyway. The next `sandbox_exec` reports once that the work since the last good save is lost. | Each alarm run makes the Durable Object active, so the 30-minute timeout never ends a container whose save keeps failing (inferred, not measured). Six hours is also the longest inactivity timeout. | Retrying without end, at about $0.03 an hour. Stopping at the first failure, which loses work to one R2 error (open decision 14). |
| D49 | `UserAgent` rebuilds a request that carries a secret before it leaves. It reads the host only from the request URL. It sets `Accept-Encoding: gzip, br`, drops `Range` and `If-Range`, refuses an `Upgrade`, and gives the request 600 s. It answers 502 to a response whose `Content-Encoding` the runtime does not decode. | The mask needs the whole decoded body, and a command controls its own request headers. It could ask an origin for `zstd`, which the runtime hands over still compressed, or for the repeated value a few bytes at a time. Frames on an upgraded connection never pass the mask. A response that never ends would hold its buffer open, and 600 s is the longest a foreground command runs. | Sending the command's headers unchanged. Masking compressed bytes. |

## Shapes

```ts
// src/sandbox/user-sandbox.ts: what UserAgent calls over RPC. Tests replace it with a fake.
export type Session = { id: string; startedAt: number };
export type ExecInput = { command: string; timeoutSeconds: number; background: boolean };
export type ExecResult = {
	session: Session;
	exitCode: number; // 124 after the time limit, 137 when the command ignored it
	output: string; // stdout and stderr together: the first 3,000 and the last 9,000 characters
	cutBytes: number;
	saveError: SaveProblem | null; // "failing" while saves fail, "lost" once when the container stopped first
};
export type SaveProblem = { kind: "failing" | "lost"; error: string }; // src/sandbox/workspace.ts
export type FileResult<T> = ({ ok: true; session: Session } & T) | { ok: false; error: string };
export type Sandbox = {
	exec(input: ExecInput): Promise<ExecResult>;
	read(path: string): Promise<FileResult<{ text: string; cutBytes: number }>>;
	write(path: string, content: string): Promise<FileResult<object>>;
	stop(): Promise<{ savedBytes: number | null; error: string | null }>;
	status(): Promise<{ session: Session | null; savedAt: number | null }>;
	fetch(request: Request): Promise<Response>; // S9e: one preview request
};

// src/agent/sandbox/egress.ts: the pure half of the decision.
export type Egress =
	| { kind: "deny"; code: "host" | "scheme" | "secret"; reason: string }
	| { kind: "forward"; secrets: readonly string[] }; // names of the handles found in header values
export function planEgress(url: URL, headers: Headers, allowed: ReadonlySet<string>): Egress; // S9c shipped (url, allowed)

// UserSandbox storage, one key.
type Saved = {
	last: { record: DirectoryBackupRecord; at: number } | null;
	stale: DirectoryBackupRecord[];
	failed: (SaveProblem & { since: number }) | null; // when this run of failures began
};
```

```sql
CREATE TABLE sandbox_sessions (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, ended_at INTEGER);
CREATE TABLE sandbox_hosts (host TEXT PRIMARY KEY, approved_at INTEGER NOT NULL);
CREATE TABLE sandbox_ports (token TEXT PRIMARY KEY, session_id TEXT NOT NULL, port INTEGER NOT NULL, created_at INTEGER NOT NULL);
```

| Tool | Step | Risk | Pi may run it again |
| --- | --- | --- | --- |
| `sandbox_exec` | S9a | `audit` | No |
| `sandbox_read` | S9a | `none` | Yes |
| `sandbox_write` | S9a | `none` | Yes |
| `sandbox_stop` | S9a | `none` | Yes |
| `sandbox_allow_host` | S9c | `approve` | Yes |
| `sandbox_expose_port` | S9e | `audit` | Yes |

Every sandbox tool is offered in `chat` and `routine` mode, and not in `browser` mode.

## Facts S9 relies on

**The SDK**
- S9 uses `@cloudflare/sandbox` 1.0.3, the SDK that the pages under `developers.cloudflare.com/sandbox/` describe. `UserSandbox` is a plain `DurableObject` that drives `this.ctx.container`. The package exports only helpers: `Files`, `DirectoryBackup`, and `DirectoryBackupGateway`.
- The `cloudflare:sandbox-stable` skill describes SDK 0.x (`getSandbox()`), which gets fixes only until 2026-12-31. The `sandbox-next` skill describes a 0.13 line that 1.0 did not ship. Follow neither.
- The Dockerfile copies `sandbox-shim` from `docker.io/cloudflare/sandbox:1.0.3`. The tag must match the npm version. The docs' example pins 1.0.1.
- The `durable_object` scheduling policy is in public beta and cannot be changed after the container application exists.

**Lifetime**
- A container runs while its Durable Object is active, then for the inactivity timeout, at most 6 hours. Code inside the container does not count as activity.
- A new Durable Object instance starts with no timeout, so the constructor sets it again when the container runs.
- A deploy restarts the Durable Object and not the container. A command keeps running after the call that started it ends.
- Out of memory stops the container. `basic` has 1/4 vCPU, 1 GiB of memory and 4 GB of disk.
- An alarm run makes the Durable Object active, so an alarm that keeps retrying restarts the inactivity timeout each time. This follows from the first rule and has not been measured.
- The platform retries an `alarm()` that throws at most six times, so the handler catches a failed save and sets the next alarm itself.

**Commands and files**
- `container.exec(argv)` runs no shell and has no time limit. `output()` holds all output in Durable Object memory, so `UserSandbox` reads the stream and keeps the head and the tail.
- In production the stdout of `exec` ends only when every process holding its pipe exits, not when the process exits. `sleep 300 & echo started` held a call for 300,095 ms. Locally the stream ended after 2.2 s. A foreground command therefore writes to a file in `/tmp`, which `UserSandbox` reads after `timeout` exits (S9b).
- Never cancel a stream from `Files` partway. Cancelling a `readFile` body makes the SDK send `kill(9)` to `sandbox-shim`. On the Ubuntu CI runner (Docker 29.4.2), the next `exec` on that object never returned, and workerd later logged "Inspecting Docker exec failed with [404]". macOS did not show it. `read` runs `head -c` instead, so every process ends on its own (`06b3d4a`).
- In production a command's environment is `PATH` plus what `exec` passes. The image's `ENV` lines do not reach it. Locally it also gets the image's `ENV` and workerd's `CLOUDFLARE_*` placeholders.
- A restore swaps the directory in one step and needs disk room for both copies. Locally it fails with `EXDEV` for a directory that the image contains, so the image has no `/workspace`.
- `DirectoryBackup` takes the name of the R2 binding and a key prefix that ends in `/`. `DirectoryBackupGateway` reads the bucket from `env`, so `UserSandbox` never does. `delete()` needs no running container and succeeds when the object is already gone. `backups.intercept()` must not run while a backup or restore may be running, because it replaces that operation's grant.
- Signal 15 to `timeout` reaches the command, and `--kill-after` still applies. A plain `sleep` ended in 26 ms with exit 143, and one that ignored the signal ended after the 2 s grace with exit 137. Signal 9 kills `timeout` alone and leaves the command running. Run in the sandbox image with `docker run` on 2026-11-30. A container probe from the container pool then showed that `ExecProcess.kill(15)` delivers it: exit 143 about 80 ms after the kill, or 137 after 5,095 ms for a command that ignores TERM (S9b).

**Local probes of S9a.** One run each on 2026-11-30, against a real container from the container pool. The probe file was not kept.
- The pid that a background command returns is the command itself, with parent 1 and its own session. `kill <pid>` ended it.
- `stop()` during `sleep 30` resolved that `exec` with exit 137, about 75 ms after the stop. The next command got a new session.
- `sleep 20 & echo started`, a foreground command that leaves a child holding its output, returned exit 0 after 2.2 s. A normal command takes about 0.2 s. Production waits for the pipe to close, and S9b sends foreground output to a file because of it.

**Egress**
- With `enableInternet: false`, only traffic that an intercept handles can leave. DNS lookups get a placeholder address. With no intercept (S9a), a lookup timed out after 5 s in production and failed at once locally.
- A local `wrangler dev` reload drops every intercept and leaves the container running. An abort of the Durable Object keeps them. Registering them again takes about 8 ms, which is why a new instance repeats step 3.
- After the trust script, `curl`, `git` and Python need no variable. Node needs `NODE_EXTRA_CA_CERTS`.
- A catch-all takes every hostname registered after it, which is the SDK's own note on `backups.intercept()`. A hostname registered before it can be registered again, and every save and restore does that with a new grant. A local probe on 2026-11-30 registered a catch-all after `backups.intercept()`, aborted `UserSandbox`, and saved from the new instance, once without and once with a second catch-all registration. Both saves worked, and so did a restore. One run, and the probe file was not kept.
- `scripts/guard.ts` allows `fetch()` only in `src/channels/` and `src/integrations/`. `fakeHost` in `test/helpers.ts` replaces `globalThis.fetch`, which is how the Exa, Google and Kernel tests fake their hosts.
- With `global_fetch_strictly_public`, a `fetch()` to the Worker's own zone enters Cloudflare like a request from the Internet and can reach this Worker again. Without it, the request goes to the zone's origin server and skips Workers and the zone's security settings (the compatibility flags page, read 2026-11-30).
- The URL that `SandboxEgress` receives comes from the request's `Host` header, for HTTP and for HTTPS. The TLS server name only picks the intercept, and the catch-all takes every name (Cloudflare's outbound traffic page, read 2026-11-30). So the URL is the one host to check, and `fetch` sends the request to that URL. A local probe on 2026-11-30 agreed: `curl -H 'Host: other.test' https://origin.test/` was denied as `other.test`, and `curl -H 'Host: origin.test' https://other.test/` reached `origin.test`.
- A command controls every other request header. In the same probe, `Accept-Encoding: deflate, gzip, br, zstd` from `curl --compressed` and `Range: bytes=0-3` reached `sendOutbound` unchanged. A handle in `Authorization` and in `X-Token` arrived whole.
- Request bodies pass through the path. A second probe sent a form POST, a JSON PUT, 3 MiB with a length, 3 MiB chunked, and a POST from Node and from Python. Each arrived whole. A 20 MiB response came back in 0.15 s. Each 3 MiB upload from `curl` took 1.1 s against 0.1 s for a small one. `curl` sent `Expect: 100-continue` with them, and its one-second wait for the interim answer is the likely cause (inferred).
- The Workers runtime decodes a `gzip` or `br` body when code reads it, and encodes a body to match its `Content-Encoding` header on the way out (the Fetch page, read 2026-11-30). The second probe showed the second half: plain text that a fake origin returned with `content-encoding: gzip` reached `curl` as gzip bytes. So a fake origin cannot show the decoding. The page names only gzip and brotli, so another coding, such as `zstd`, reaches the Worker still compressed (inferred).
- `update-ca-certificates` writes the bundle again from `/usr/share/ca-certificates` and `/usr/local/share/ca-certificates`, so it drops a CA that was only appended. Run in the sandbox image with `docker run` on 2026-11-30: 149 certificates became 148, and `openssl verify` then failed for the appended one. With a copy in `/usr/local/share/ca-certificates/`, the bundle kept 149 and the check passed. The command took 11 s under Rosetta.
- `new TextDecoder("latin1")` decodes windows-1252. Node 24 turned byte 0x80 into U+20AC and 0x9F into U+0178, as the Encoding standard says. Bytes become characters one for one only through `String.fromCharCode`.
- Both probes ran once each against a real container from the container pool. The probe files were not kept.

**Local numbers from the prototype.** A Mac running the amd64 image under Rosetta, two runs each, local R2. They show the overhead of our code, not production speed, and no run named what limits them.

| What | Local result |
| --- | --- |
| `start()` to the first command | 410 to 441 ms |
| The same with intercepts, trust and an empty restore | 633 to 642 ms |
| A command on a running container | 41 to 47 ms |
| A command that makes one HTTPS request through `UserAgent` | 188 to 204 ms |
| Save 100 MiB of random files, then restore them | 1.8 to 1.9 s, then 1.8 to 2.9 s |
| A 200 MiB response streamed through | 0.40 to 0.42 s |
| A 300 MB command output, cut to head and tail | 2.2 to 2.7 s |

## S9a. The container and commands

- [x] Depends on: nothing. Before the first push, check that the CI token has **Containers: Edit** and that the account is on Workers Paid. List stale container applications with `bunx wrangler containers list`. The S0 scaffold may have left `pi-durable-personal-agent-sandbox`, and the owner decides whether to delete it. Result: no `pi-durable-personal-agent-sandbox` was left. The list held only `durable-muse-museowner` and `durable-muse-staging-museowner`, which belong to another project, so nothing was deleted. CI pushed the image and created `pi-durable-personal-agent-user-sandbox`, which proves the token's scope and the paid plan.
- [x] Files: `package.json` and `bun.lock` (`@cloudflare/sandbox@1.0.3`, script `test:sandbox`), `wrangler.jsonc`, `worker-configuration.d.ts`, `src/sandbox/Dockerfile`, `src/sandbox/user-sandbox.ts`, `src/worker.ts`, `src/agent/sandbox/sessions.ts`, `src/agent/tools/sandbox.ts`, `src/agent/db.ts`, `src/agent/harness.ts`, `src/agent/user-agent.ts`, `scripts/guard.ts`, `scripts/guard-allow.json` (the hash of migration 9), `vitest.config.ts`, `vitest.sandbox.config.ts`, `.gitignore`, `test/worker.ts`, `test/modes.test.ts`, `test/memory.test.ts` (the migration tests drop the new table), `test/durations.json`, `test/sandbox-tools.test.ts`, `test/sandbox/commands.test.ts`, `.github/workflows/ci.yml`, `README.md`. `biome.json` did not need a change.
- [x] Change: `wrangler.jsonc` gains the `USER_SANDBOX` binding, migration `v3` with `new_sqlite_classes: ["UserSandbox"]`, and a `containers` entry named `pi-durable-personal-agent-user-sandbox` with `scheduling_policy: "durable_object"`. The class name is new because `v2` deleted `Sandbox`.
- [x] Change: the image is `node:24-trixie-slim` with `curl`, `git`, `python3`, `ca-certificates`, `procps` and `tini`, plus `sandbox-shim`. `tini` is PID 1, because `sleep infinity` as PID 1 left a zombie after each killed command.
- [x] Change: `UserSandbox` runs steps 1, 6 and 7 of the start sequence and `mkdir -p /workspace`. `exec` runs `timeout --kill-after=5 <seconds> bash -lc <command>` through the queue (D42). The time limit defaults to 60 s and is capped at 600 s on the server. With `background: true`, the command runs under `setsid` with its output in `/tmp/sandbox/<id>.log`, and `exec` returns at once. A background command has no time limit, because the servers of S9e must outlive 600 s. `stop` skips the queue, so it can end a command that is still running.
- [x] Change: `AgentDeps` gains `sandbox: Sandbox`. `UserAgent` builds it from `env.USER_SANDBOX.getByName(ownerId)` in a protected method that `test/worker.ts` overrides with a fake.
- [x] Change: `sandbox_exec` returns the exit line, then the output wrapped by `untrusted("sandbox", …)`. Each sandbox tool records the returned session in `sandbox_sessions` and closes any other open row. A call that throws returns its reason and logs `sandbox_error`, and the result says the command may still have run.
- [x] Change: a `sandbox` prompt section appears in `chat` and `routine` mode. It says what the sandbox is for, that nothing in it survives a stop yet, and that the network is blocked. S9b changes the second point to "only `/workspace` survives a stop".
- [x] Change: `scripts/guard.ts` allows `ctx.container` only in `src/sandbox/`, allows `USER_SANDBOX` only in `src/agent/user-agent.ts` and `src/worker.ts`, and refuses the name of a secret binding anywhere in `src/sandbox/`.
- [x] Change: `vitest.config.ts` reads a copy of `wrangler.jsonc` with `dev.enable_containers` off, as `a2101cf` did. `vitest.sandbox.config.ts` reads `wrangler.jsonc` itself and includes only `test/sandbox/`. CI gains a `sandbox` job that runs `bun run test:sandbox`, and `deploy` needs it.
- [x] Result: the owner asks the agent to run a command and reads its output in the reply.
- [x] Unit, default pool: `sandbox_exec` reports the exit code, a timeout, and a cut output. It writes its `audit` row before the command runs. A command cut off by a restart ends as `outcome_unknown`, the owner is told once, and the model does not run it again. A call that throws keeps its reason and settles the row `failed`. `test/modes.test.ts` pins the sandbox tools and the `sandbox` section to `chat` and `routine`. `bun run guard` fails on each of the three new rules.
- [x] Unit, container pool: a command returns its output and exit code. `sleep 30` with a 3 s limit exits 124. `yes | head -c 300000000` returns the head, the tail and the right count. `env` and `/proc/1/environ` hold no value from `TEST_BINDINGS`. A background command returns at once and still runs. After a killed command, `ps` shows no defunct process. Also: the session stays the same until `stop()`, a 5 MB read is cut to 12,000 characters, and a removed marker gives a new session in the same container. 8 tests, about 29 s with the image cached.
- [x] Live, on `wrangler dev` with Docker and then in production. Ask the agent to run four commands in turn: `uname -sm`, `env`, `curl -m 5 https://example.com`, and `sleep 120` with a 5 second limit. Pass: the first reply has `Linux x86_64`. The `env` output has no name or value of a Worker secret. The `curl` fails. The `sleep` ends with exit 124 in about 5 s. Result, 2026-11-29: both passed through the verify-personal-agent skill, locally on `d417a4d` and in production on `06b3d4a`. `curl` failed with exit 6 ("Could not resolve host") locally and with exit 28 ("Resolving timed out after 5001 milliseconds") in production. `sleep` took 5.36 s locally and 5.04 s in production. Every `sandbox_exec` has an audit row written by the gate. The test chat was erased in both places.
- [x] Perf: the `tool-timing` line for `sandbox_exec` in Workers Logs, for the first command after `sandbox_stop` and for the next one. Measure production first, five runs each, and record the median and range here. The local figures are 410 to 441 ms and 41 to 47 ms. Fail: a first command over 5 s or a next command over 1 s at the median. Production, 2026-11-29, five runs of stop, `echo first`, `echo next`, read with `wrangler tail`: the first command after a stop had a median of **247 ms** (186 to 261 ms). The next command had a median of **33 ms** (28 to 35 ms). Each stop ended its container: the five runs left five distinct session ids in `sandbox_sessions`, each started about 1 s after the last ended. The first command after the deploy took 8,410 ms. That is a fresh container application on a host without the image, and it is reported apart from the warm path (inferred, not measured further). Locally the first command took 885 ms and later ones 193 to 242 ms.
- [x] Risk: `wrangler deploy` puts the Worker live before it builds the image, so a failed build leaves a Worker whose sandbox tools fail. The Prod check catches it. This step cannot be rolled back with `wrangler rollback`, because it adds a Durable Object class and a container application. What happened: the first push (`d417a4d`) never deployed, because the `sandbox` job hung on Linux (see "Facts S9 relies on"). `06b3d4a` fixed it and deployed in 70 s, of which pushing the image took about 4 s.

## S9b. A workspace that survives a stop

- [x] Depends on: S9a.
- [x] Files: `src/sandbox/user-sandbox.ts`, `src/sandbox/workspace.ts`, `src/worker.ts` and `test/worker.ts` (both export `DirectoryBackupGateway`, and the fake gains a save error and a scripted stop result), `src/agent/tools/sandbox.ts`, `src/agent/harness.ts`, `scripts/guard.ts`, `test/sandbox/workspace.test.ts`, `test/sandbox-tools.test.ts`. Result: also `test/sandbox/commands.test.ts` (the stop test now expects a save, and a new test for a child that holds the output), and one line in `biome.json`, whose `noConsole` exception for `src/agent/tool-timing.ts` now covers `src/sandbox/user-sandbox.ts`. No binding, and `wrangler.jsonc` is unchanged. `ctx.exports.DirectoryBackupGateway` type-checks with no cast once `src/worker.ts` exports the class.
- [x] Change: `scripts/guard.ts` lets `src/sandbox/` write an alarm. The rule "an alarm write" allowed only `src/agent/user-agent.ts`. `UserSandbox` writes its own JSON log line, because the layer rule from S9a keeps `src/sandbox/` from importing `logTiming` in `src/agent/`. `src/sandbox/` uses no timer, which the guard already refuses.
- [x] Change: `UserSandbox` builds `new DirectoryBackup(container, ctx.exports.DirectoryBackupGateway, { binding: "FILES", prefix })`, where `prefix` is `sandbox/<ownerId>/`. The owner id is `ctx.id.name`, as in `UserAgent`, and a missing name throws.
- [x] Change: the `sandbox` prompt section, and the description and result of `sandbox_stop`, say that only `/workspace` survives a stop, that the sandbox stops after 10 idle minutes, and that a background command ends with it. S9a says nothing survives a stop and names 30 minutes.
- [x] Change: steps 2 and 5 of the start sequence. A new instance that finds the container running repeats step 2. A save runs `backups.backup({ dir: "/workspace" })` with no `exclude` and no `signal`. It stores the new record with the old one added to `stale` in one write, then deletes each stale record from R2 and removes it from the list. A delete that fails stays in `stale` and logs `sandbox_delete_failed`.
- [x] Change: the idle clock (D46). The end of `exec`, `read` and `write` sets the alarm 10 minutes ahead. The alarm does nothing while a call is in flight or when the container is not running. Otherwise it saves and then calls `destroy()`, as one unit in the queue. `status` never moves the alarm and never starts the container. The in-flight count starts when a call arrives, before it waits on the queue, and the unit checks it again inside the queue.
- [x] Change: `sandbox_stop` ends the running foreground command with signal 15, waits for it to exit, then runs the same save and `destroy()` unit (D47). After `exec` or `write`, a save runs when unsaved work may be over 15 minutes old: the newer of the last save and the session start (D39). A fresh session restores the last save, so it does not save right after its first command. A save never runs without the marker (D40). Result: `ExecProcess.kill(15)` reaches `timeout`, which passes it on. In a container probe a plain `sleep 300` ended with exit 143 about 80 ms after the kill, and one that ignored TERM ended with 137 after 5,095 ms. `sandbox_exec` names exit 143 as a stop.
- [x] Change: a failed save keeps the container, stores the error with the time of the first failure, and sets the alarm again. The alarm handler catches the failure itself. Six hours after the first failure, the alarm calls `destroy()` without a save (D48). Result: the unit tries the save once more, and destroys only when that fails past the cap. A new container that finds a stored failure marks it `lost`.
- [x] Change: `sandbox_exec` appends the save error to its result while one is stored, and reports once when the 6-hour cap lost work. `sandbox_stop` reports the saved size, which is the stored, compressed size. `UserSandbox` logs `sandbox_save` and `sandbox_restore` with bytes and milliseconds, and `sandbox_stop` with its reason. Result: `ExecResult.saveError` is `{ kind: "failing" | "lost"; error }`. A container that stops while saves fail, whether at the cap or because the platform stopped it, is reported as lost.
- [x] Change, found by the production Live check: a foreground command sends its output to a file. In production `sleep 300 & echo started` returned after 300,095 ms. Bash and `timeout` had exited, but the backgrounded `sleep` held the stdout pipe of `exec`, and with it the queue and `sandbox_stop`. Locally it returned in 2.2 s, so only production showed the gap. The script now starts with `exec >/tmp/sandbox-<id>.out 2>&1 </dev/null`, so a child inherits the file. After `timeout` exits, one `cat; rm` streams the file through the same head-and-tail capture. `timeout` is still the process that `exec` starts, so signal 15 still reaches it (`da830f9`).
- [x] Result: a file the agent wrote yesterday is still in `/workspace` today. Production showed it across an explicit stop and across the idle stop.
- [x] Unit, default pool: the pure rules that decide when a save is due and when the 6-hour cap is reached. A stored save error appears in the next `sandbox_exec` result. `bun run guard` still fails on an alarm write under `src/agent/tools/`. Result: also `afterSave` keeps a lost notice, `afterFailure` keeps the first failure time, and `sandbox_stop` shows the saved size. A failed stop is an error and leaves the session row open. `bun run check`: 356 tests pass.
- [x] Unit, container pool: a file survives `stop()` and the next command. A restore replaces a `/workspace` that is not empty. With the marker removed from a running container, the next call restores the last save and does not save over it. The alarm saves and then stops the container. The alarm does nothing while a command runs, and `status()` does not move it. `stop()` during `sleep 300` returns within 10 s, and a file written before it is in the next session. A save that fails leaves the container running. A second save deletes the first record from R2. The tests fire the alarm with `runDurableObjectAlarm` from `cloudflare:test`, which `@cloudflare/vitest-plugin` 1.9.2 exports. Result: all pass, plus `sleep 30 & echo started` returning in under 5 s. 16 tests in about 30 s with the image cached. A failing save is made by replacing `/workspace` with a file through a raw `exec`. A save is made due by rewriting the session marker's start time and the stored `last.at`.
- [x] Live, on `wrangler dev` and then in production: ask the agent to write a random word to `notes/a.txt` and to stop the sandbox, then to read the file. Then write a second word, send nothing for 11 minutes, and read it. Last, ask it to run `sleep 300 & echo started` with no time limit set. Pass: both reads return the word. Workers Logs show a save and a stop with reason `idle` before the second read. The `tool-timing` line for the last command is under 5,000 ms. If that command hangs in production, stop and tell the owner, because the queue is blocked. Result, 2026-11-29, through the verify-personal-agent skill, locally on `0ad312d` and in production on `0ad312d`, then `da830f9`:
  - Both reads returned their word in both places.
  - Production saved 237 B in 421 ms, stopped, and restored in 87 ms.
  - After the write at 14:12:22, production logged `sandbox_save` (306 B, 561 ms) and `sandbox_stop` reason `idle` at 14:22:23, and the 14:24 read restored the file.
  - The last command took 2,191 ms locally but 300,095 ms in production. The owner was asked and chose the file fix above. On `da830f9` the command took 235 ms in production and 872 ms locally, the local figure with a cold start and a restore.
  - The test chat was erased in both places. Evidence is in `.wrangler/verify/20261129T140829Z/`.
- [x] Perf: the `sandbox_save` and `sandbox_restore` log lines. Fill `/workspace` with `head -c 100M /dev/urandom`, then stop and read. Measure production first, five runs. The local figures are 1.8 to 1.9 s to save and 1.8 to 2.9 s to restore. Fail: either over 20 s at the median. End the production run by deleting the file and stopping, so the owner's last save is small. Production, 2026-11-29, `da830f9`, five rounds of stop and read, read from Workers Logs (`wrangler tail` dropped two saves and two restores):
  - Save: median **1,931 ms**, range 1,173 to 2,668 ms.
  - Restore: median **1,149 ms**, range 939 to 1,220 ms.
  - The 100 MiB of random data was stored as 104,860,504 bytes, so zstd saved nothing.
  - The save right after the file was written took 2,987 ms. It ran because the session was over 15 minutes old.
  - The first read after the deploy took 8,045 ms. 1,191 ms of that was the restore, and the rest was the container start. That fits S9a's 8.4 s first start after a deploy (inferred).
  - The last save is 319 B.
  - Not profiled. The median save moves about 54 MB/s and the median restore about 91 MB/s, which says nothing yet about whether tar and zstd on 1/4 vCPU or the transfer to R2 limits them.
- [x] Risk: a restore needs free disk for the restored files, and for both copies when `/workspace` is not empty. `basic` has 4 GB of disk, and the image uses part of it. A background command that writes during a save can leave a torn file in that save. A crash between `backup()` and storing the record leaves one R2 object that nothing deletes. Found while building:
  - A record that can never be restored (`BACKUP_NOT_FOUND`, `BACKUP_INTEGRITY`) fails every start, so the owner is stuck until someone drops the record. That needs an owner decision.
  - `stop()` signals only the running command. A second `exec` already queued behind it, from parallel tool calls, runs before the stop.
  - A foreground command's output now passes through the container's disk, so a 300 MB output needs 300 MB free until the call ends.

## S9c. The egress allowlist and host approval

- [x] Depends on: S9b.
- [x] Files: `src/sandbox/egress.ts`, `src/sandbox/user-sandbox.ts`, `src/worker.ts` and `test/worker.ts` (both export `SandboxEgress`), `src/agent/sandbox/egress.ts`, `src/agent/sandbox/hosts.ts`, a new client module under `src/integrations/` that holds the one `fetch`, `src/agent/db.ts`, `src/agent/user-agent.ts`, `src/agent/tools/sandbox.ts`, `src/agent/harness.ts`, `wrangler.jsonc`, `worker-configuration.d.ts`, `scripts/guard.ts`, `scripts/guard-allow.json` (the hash of migration 10), `test/sandbox-egress.test.ts`, `test/sandbox/egress.test.ts`, `test/sandbox-tools.test.ts`, `test/modes.test.ts` and `test/memory.test.ts` (both migration tests drop the new table, and the first pins the tool list), `test/durations.json`. Result: also `src/integrations/egress.ts`, which holds `sendOutbound`, the one `fetch`. Also one line in `biome.json`, whose `noConsole` exception now covers `src/sandbox/egress.ts`, and `test/helpers.ts`, where a `fakeHost` call records its `redirect`.
- [x] Change: steps 3 and 4 of the start sequence. A new `UserSandbox` instance registers the intercepts again when the container runs. A call that finds no marker registers steps 2 and 3 again before it runs steps 4 to 6. As shipped, step 2 runs in the constructor and in the call that started the container, so a start that failed after step 1 would leave a container with no intercept until the next instance. The trust script can run twice. Each command gets `NODE_EXTRA_CA_CERTS`. Result: the constructor runs `#intercept()` when the container runs. Every call that finds no marker runs `#intercept()` and then `#trust()`, whether it started the container or found it running. The trust script copies the image's bundle once to `ca-certificates.image.crt`. It waits up to 10 s until the CA file holds a whole certificate (`END CERTIFICATE`, found by review). Then it writes the copy plus the CA through a temporary file and `mv`. A trust that fails throws, so the call fails and no marker is written.
- [x] Change: `SandboxEgress` reads the owner id from its props, calls `env.USER_AGENT.getByName(ownerId).egress(request)`, and returns the answer. When that call throws, it answers 502. It never sends a request itself. Result: on a throw it logs `sandbox_egress_failed` with the host and the error, and nothing else.
- [x] Change: `UserAgent.egress(request)` calls `planEgress`. It denies a host that is not in `sandbox_hosts`, an IP address, and a port other than 80 or 443. A denial is a 403 with the header `x-sandbox-denied` and a body that names the host and `sandbox_allow_host`. An allowed request goes out with `redirect: "manual"` through one function in the new client module, because the guard allows `fetch()` only in `src/channels/` and `src/integrations/`. The response returns without an `x-sandbox-denied` header from the origin. `UserAgent` logs `sandbox_egress` with the host, the decision, the status and the milliseconds, and never a path, a query or a header. Result: `planEgress` and `egress` live in `src/agent/sandbox/egress.ts`. `UserAgent.egress` passes them the database, the clock, `sendOutbound` and the denied-host memory. A scheme other than http or https is denied with code `scheme`. The `forward` line is logged once the origin answers, so its `ms` includes the outbound `fetch`. A send that throws answers 502 and logs `unreachable`.
- [x] Change: `scripts/guard.ts` lets `src/sandbox/egress.ts`, and no other file under `src/sandbox/`, read the `USER_AGENT` binding. `MUST_CATCH` gains that case, and the reason of the `src/sandbox/` layer rule names the one exception. Result: a new site rule, "the USER_AGENT binding", allows only `src/worker.ts` and `src/sandbox/egress.ts`.
- [x] Change: `sandbox_allow_host` takes one to five exact DNS names and a reason. It refuses an IP address, a wildcard, a port, and a name with no dot. It stores each name in lower case with no trailing dot, and `planEgress` puts the request's hostname in the same form before it compares. It is `approve`, so the gate parks it, and it inserts the rows once the owner approves. A second run inserts nothing new. Result: `prepareArguments` parses the names, so a bad name fails before any card shows. Migration 10 adds `sandbox_hosts (host TEXT PRIMARY KEY, approved_at INTEGER NOT NULL)`. The insert is `ON CONFLICT DO NOTHING`, so a rerun adds no row and names the hosts that were already approved.
- [x] Change: `UserAgent` remembers each denied host in memory. `sandbox_exec` lists the hosts denied while its command ran. The `sandbox` prompt section lists the allowed hosts and says to ask with `sandbox_allow_host` after a 403. That section and the description of `sandbox_exec` both say today that the network is blocked, and both change. Result: the memory is a ring of the last 100 denied hosts plus a counter. `sandbox_exec` marks the counter before the call and lists what came after it. It lists a host only when the host is not approved and holds only host characters (found by review). So a port denial on an approved host is not listed, and a denied name cannot carry text into the result.
- [x] Change: `wrangler.jsonc` gains the `global_fetch_strictly_public` flag, so a request to an approved host on the owner's own zone goes through Cloudflare and not straight to the origin. `wrangler dev` ignores the flag. `bun run types` writes `worker-configuration.d.ts` again.
- [x] Result: a command that needs a new host fails with 403, the owner gets an approval card that names the host, and the command works after a tap. Shown in production on 2026-11-29. See Live.
- [x] Unit, default pool: `planEgress` over a table of URLs. `UserAgent.egress` against `fakeHost` returns the origin's body for an allowed host, returns a redirect without following it, and drops a forged `x-sandbox-denied`. `sandbox_allow_host` parks, inserts on approve, and inserts nothing on deny or expiry. It refuses each bad name. A denied host appears in the `sandbox_exec` result. `SandboxEgress` answers 502 when `UserAgent.egress` throws. `bun run guard` fails on a `USER_AGENT` read in `src/sandbox/user-sandbox.ts`. Result: in `test/sandbox-egress.test.ts` and `test/sandbox-tools.test.ts`. A port denial on an approved host and a name with odd characters are left out of the `sandbox_exec` list. `bun run check`: 404 tests pass.
- [x] Unit, container pool: `curl` to an unlisted host prints 403. After the host is allowed, `curl`, Node `fetch`, Python `urllib` and `git ls-remote` all reach the fake origin with no TLS error. `curl http://1.1.1.1/` prints 403. A raw TCP connection receives no byte. After `ctx.abort()` on `UserSandbox`, a request still reaches `UserAgent.egress`, and a save and a restore still work. A container that a test starts raw, with no intercept and no marker, gets both on the next call, so `curl` to an unlisted host prints 403. Result: `test/sandbox/egress.test.ts`, 5 tests. `fakeHost` fakes an origin in the container pool as well, because `SandboxEgress` and `UserAgent` run in the test's isolate, where the patched `fetch` answers. The raw TCP test counts bytes with `wc -c`. The abort test takes a fresh stub after the abort. `bun run test:sandbox` passes 21 tests with Docker running. The sandbox CI job passed on Ubuntu for `324637c` and `beac44a`.
- [x] Live, on `wrangler dev` and then in production: ask the agent to fetch `https://example.com` with `curl` in the sandbox. Approve on the web card locally and on Telegram in production. Then ask for a second host and deny it. Then ask for one command that reaches `https://example.com` with Node `fetch`, Python `urllib` and `git ls-remote`, and for one that reads 30 bytes from `140.82.112.3:22` through `/dev/tcp` under a 6 s `timeout`. Last, write a word to a file, send nothing for 11 minutes, and read it. Pass: the first run reports 403 and names `example.com`. The card shows `sandbox_allow_host` with that host. The run after the approval prints the page. The denied host still returns 403. None of the three clients reports a TLS error. The raw TCP read returns no byte. Workers Logs show `sandbox_save` and a stop with reason `idle` before the last read, which returns the word. The idle alarm runs on a new instance, so this is the production proof that a save works after the intercepts are registered again. The production run leaves `example.com` approved, because the remove button comes with S10. Result, 2026-11-29, through the verify-personal-agent skill, on `324637c` and `beac44a`:
  - Locally, the first `curl` got 403. The card named `example.com`, and after Approve the page title printed. A card for `www.iana.org` was denied. Node and Python got 200. `git ls-remote` reached the host and exited 128 with "repository not found", and no client reported a TLS error. `www.iana.org` still got 403, and the raw TCP read got 0 bytes. After 11 idle minutes, the log showed `sandbox_save` (410 B, 192 ms) and `sandbox_stop` reason `idle`, and the read restored the word.
  - In production, the first result said "The sandbox refused requests to example.com while this command ran", which only `beac44a` writes. The card showed `sandbox_allow_host` with `{"hosts":["example.com"],...}` on the web and in Telegram. The owner approved it on the web card: the decision came as a socket message, and the tail held no Telegram webhook. So the approval did not go through Telegram. The owner denied `www.iana.org` in Telegram (`POST /api/telegram/web`), and the gate recorded the call as blocked.
  - In production, the audit row of the three-client command read: Node 200, Python 200, git exit 128 "repository not found" with no TLS error, `www.iana.org` 403, raw TCP 0 bytes. After the write at 15:46:44, the log showed `sandbox_save` (407 B, 552 ms) and `sandbox_stop` reason `idle` at 15:56:45. The 15:58 read restored 407 B in 80 ms and returned the word.
  - `example.com` stays approved in production. No other host is approved there.
  - The test chat was erased in both places. Evidence is in `.wrangler/verify/20261129T152610Z/` and `.wrangler/verify/20261129T154323Z/`.
- [x] Perf: `curl -s -o /dev/null -w '%{time_total}' https://example.com/` in the sandbox. Measure production first, five runs. The local figure is 0.18 s. Fail: over 2 s at the median. Print `time_namelookup`, `time_appconnect` and `time_starttransfer` beside the total, and read the `sandbox_egress` line for the same request, so the result can say which part limits it. Production, 2026-11-29, `beac44a`, five curls in a row in one command:
  - Total: median **0.108 s**, range 0.032 to 0.166 s.
  - DNS took about 1 ms. The TLS handshake (`time_appconnect`) took 18 to 98 ms. The request, from `appconnect` to `starttransfer`, took about 11 ms. Of that, the `sandbox_egress` line for the same request shows 2 to 4 ms in `UserAgent`, the policy read plus the outbound `fetch`.
  - The handshake with the container's intercept limits it, at 55 to 87% of each total. The handshakes fall into two groups, about 18 ms and about 95 ms. I did not find out why.
  - `example.com` answered the Worker in 2 to 4 ms, so a distant origin will add its own round trip (inferred).
- [x] Risk: an approved host receives whatever a command sends to it. Approving `github.com` lets a command push to any repository there. More risks that the review of S9b found:
  - An approved host stays approved until S10 adds the remove button.
  - With a network, `/workspace` grows, and a save runs inside the command that triggers it. Production saved 100 MiB in about 2 s, so 1 GiB would add about 20 s to one command every 15 minutes (inferred from one size).
  - A request from a background command wakes `UserAgent` when it is idle.
  - A client that brings its own CA list, such as `requests` installed from PyPI, does not read the system bundle (not tested).
  - The intercepts have never run on the Ubuntu CI runner, and the hang in S9a showed only there. Result: the sandbox job passed on Ubuntu for `324637c` and `beac44a`.
  - Found while building: the denied-host memory belongs to the `UserAgent` instance. All conversations and background commands share it. A command can list a host that another command was refused at the same moment, and an eviction empties it.
  - A container that code from before S9c started keeps its marker. It gets the intercepts from the constructor but not the trust script, so its HTTPS requests fail with a TLS error until its idle stop. That fails closed, and it lasts only until the first stop after the deploy.
  - A request goes out with the headers the command sent, `Host` included. Whether an origin treats such a request differently is not checked. The review of S9c settled the `Host` part: the URL that `UserAgent` checks is built from that header, so the two cannot differ (Facts, Egress).
  - Found by the review of S9c: a command that runs `update-ca-certificates` drops the intercept's CA from the bundle, and HTTPS then fails with a TLS error until the next start. S9d fixes the trust script first.
  - Found by the review of S9c: no kept test sends a request body from a real container, and production sent only GETs. A probe showed that bodies arrive whole (Facts, Egress). The container test of S9d sends one.
  - Found by the review of S9c: `sendOutbound` has no time limit. That is right for a download, and D49 adds one for a request that carries a secret.

## S9d. The vault header swap and the response mask

- [x] Depends on: S9c.
- [x] Files: `src/agent/sandbox/egress.ts`, `src/agent/user-agent.ts` (it hands `egress` the vault and the audit effects), `src/integrations/egress.ts` (the time limit), `src/lib/encoding.ts`, `src/agent/harness.ts`, `src/sandbox/user-sandbox.ts` (the trust script only), `scripts/guard.ts`, `README.md`, `test/sandbox-egress.test.ts`, `test/encoding.test.ts`, `test/sandbox/vault.test.ts`, `test/sandbox/egress.test.ts`, `test/durations.json`. Done. `src/sandbox/user-sandbox.ts` also gained two command variables (D45), found by the local-only Live step.
- [x] Change, first and as its own commit: the trust script also copies the CA to `/usr/local/share/ca-certificates/cloudflare-containers-ca.crt`. Today a command that runs `update-ca-certificates` drops the CA from the bundle, and a package install can run it (inferred). `curl`, `git` and Python then fail with a TLS error until the next start (Facts, Egress). Done in `922d720`. The container test runs `update-ca-certificates`, then `curl` to the allowed fake origin returns 200.
- [x] Change: `planEgress(url, headers, allowed)` returns the distinct names of the handles in header values. A handle is `{{vault:<name>}}` with a name that matches `NAME_PATTERN`. The host checks of S9c come first, so a handle on a host that is not approved gets the `host` denial and no secret is opened. It denies with code `secret` a handle on an `http` URL and a handle on a request with an `Upgrade` header (D49). Done in `e9ee0f0`.
- [x] Change: for each name, `UserAgent.egress` calls `vault.openSecret(name, { kind: "sandbox", origin })`. The origin is the origin of the request URL and never a header. It answers 403 with `x-sandbox-denied: secret` and the reason when the secret is missing, the origin is not on its list, the secret is not a `note`, or the value fails D37. One failing handle refuses the whole request, and nothing is sent. The reason names the handle and never a value. Done. A table of 10 refusals in `test/sandbox-egress.test.ts` checks each case, and each one leaves a `blocked` row.
- [x] Change: `UserAgent` rebuilds the request that leaves (D49). Each handle becomes its value. `Accept-Encoding` becomes `gzip, br`. `Range` and `If-Range` are dropped. The request gets 600 s through `AbortSignal.timeout` in `src/integrations/egress.ts`. A request with no handle leaves as S9c sends it, with its own headers and no time limit. Done. Production echoed `accept-encoding: gzip, br` back for a request with a handle.
- [x] Change: before the request goes out, `effects.run` writes one `audit` row with action `sandbox_secret` and a new key for each request. Its detail holds the names, the origin, the method and the path, and no query. The row settles as `succeeded` with the HTTP status when the origin answered. It settles as `failed` when the send threw, ran out of time, or the body passed the limit. A refused use writes one `blocked` row with the handle, the origin and the reason, so the owner sees an attempt to send a secret to the wrong place. The review of S9c added the `blocked` row. Done. In production, each use left a `sandbox_secret` row with the names, the origin, the method and the path. Each row settled as `succeeded` with `HTTP 200`, or `HTTP 400` for the placeholder login.
- [x] Change: for a request that carried a secret, `UserAgent.egress` answers 502 with no body when the `Content-Encoding` of the response is anything but `gzip`, `br`, `identity` or absent (D49). Otherwise it reads the body up to 10 MiB. It counts the bytes it reads and does not trust `Content-Length`. A larger body returns 502 with no part of it (D38). It converts bytes to characters one for one with a new pair of functions in `src/lib/encoding.ts`, because `new TextDecoder("latin1")` changes bytes 0x80 to 0x9F (Facts, Egress). It runs `vault.mask` over the body and each header value, drops the status text, and returns the result without `content-length`, `content-encoding` and `x-sandbox-denied`. The text of a 502 for a failed send passes the mask as well. Done. The review found that the coding check ignored case, so `GZIP` passed undecoded. The runtime decodes only the exact lowercase label. The check now compares exactly, and tests cover `zstd`, `GZIP` and `gzip, br`. It also found a lowercase header name the mask changes; that returns 502 and is listed in README Limits.
- [x] Change: `UserAgent` logs `sandbox_mask` with the bytes, the milliseconds spent reading the body, and the milliseconds spent converting and masking it. The `sandbox_egress` line gains the number of secrets. No log line holds a value, a path, a query or a header. Done. In production, `maskMs` always reads 0. The Workers clock advances only on I/O, so the time spent masking comes from the tail's `cpuTime` (Perf).
- [x] Change: `scripts/guard.ts` adds `src/agent/sandbox/egress.ts` to the callers of `openSecret`. The `sandbox` prompt section says to send `{{vault:name}}` in a header of an `https` request. It says that only a note secret works, that the host must be approved and on the secret's own list, and that the answer comes only once the whole response has arrived. The README says the same and lists the limits. Done. MUST_CATCH gained an `openSecret` call in `src/agent/sandbox/hosts.ts`.
- [x] Result: a script in the sandbox calls an API with the owner's token, and the token never appears in the sandbox. Proved in production on 2026-11-30 (`ebbf71a`) with `/headers` and `/gzip`: the value reached the origin and the sandbox saw the handle.
- [x] Unit, default pool: All pass (`bun run check`). Mutation check: removing the body mask, the `accept-encoding` rewrite, the size limit or the header mask each fails a test.
  - A fake origin answers 200 only for the real value and repeats it in the body, in a header, and in the `Location` of a 302. The sandbox side sees the handle in all three, and the 302 is not followed.
  - The request the origin got carries the value, `accept-encoding: gzip, br`, no `range`, and `redirect` `manual`. A request with no handle keeps its own `range` and `accept-encoding`.
  - A body that holds all 256 byte values around the value comes back with every other byte unchanged.
  - A body of exactly 10 MiB passes. One byte more returns 502 with no part of the body, with a `Content-Length` and without one.
  - `Content-Encoding: zstd` returns 502 with no body.
  - An origin off the list, an `http` URL, an `Upgrade` header, a login, a card, a missing secret, a value that is not ASCII, a value with a space at its end, and a value under 8 characters each return 403, send nothing, and leave one `blocked` row. Two handles with one off the list send nothing.
  - A handle on a host that is not approved returns the `host` denial and opens no secret.
  - The `audit` row is `started` while the fake origin runs, and it settles as `succeeded` or `failed`. No row and no log line holds the value.
  - A send that throws an error holding the value returns a 502 without it.
  - `bun run guard` still fails on `openSecret` in a tool.
- [x] Unit, container pool: Both pass (`bun run test:sandbox`, 23 tests). Under Rosetta, `update-ca-certificates` took 11 s.
  - `test/sandbox/vault.test.ts` adds the secret with `UserAgent.addVaultItem`. A second `Vault` object over the same database would not update the mask that `UserAgent` holds. It runs `curl -sS -d 'x=1' -H "Authorization: Bearer {{vault:demo}}" https://origin.test/echo -o /workspace/out.json` against a fake origin that answers 200 only for the real value and repeats it. Pass: the file read back through `read` holds the handle, and `grep -rlF` for the value counts no file in `/workspace` and `/tmp`. This is also the first kept test that sends a request body from a real container.
  - `test/sandbox/egress.test.ts`: after `update-ca-certificates`, `curl` to the allowed fake origin still returns 200. Give that command 60 s, because it took 11 s under Rosetta.
- [x] Live, on `wrangler dev` and then in production, through the verify-personal-agent skill. The driver stores two note secrets in the vault form, both for `https://postman-echo.com`, and approves that one host. `pm-basic` holds `Basic cG9zdG1hbjpwYXNzd29yZA==`, Postman's public test login. `echo-test` holds a random 32-character value made for the run. Before any handle is used, send a plain header to `/headers` and to `/gzip` and check that both repeat it. Then ask the agent to run these in turn:
  1. `curl -s -w ' [%{http_code}]' https://postman-echo.com/basic-auth -H "Authorization: {{vault:pm-basic}}"`
  2. `curl -s https://postman-echo.com/headers -H "x-token: {{vault:echo-test}}" | tee /workspace/echo.json`
  3. `curl -s https://postman-echo.com/gzip -H "x-token: {{vault:echo-test}}" -o /workspace/gz.bin; (zcat /workspace/gz.bin 2>/dev/null || cat /workspace/gz.bin) | tee /workspace/gz.json`
  4. `grep -rlF "<first 8 characters of the echo-test value>" /workspace /tmp 2>/dev/null | wc -l`

  Pass: the first prints `"authenticated":true` and 200. That endpoint answered 401 for a wrong login and 400 for the handle itself, so the 200 shows that the real value arrived and needs no token from the owner. The second and the third show `{{vault:echo-test}}`. The third is the proof that the runtime decodes a real compressed body before the mask: `/gzip` repeats the request headers and answers with `content-encoding: gzip` when asked for it. All three paths were checked from a laptop on 2026-11-30. The fourth prints 0. It counts files and hides errors because a foreground command's output is itself a file in `/tmp`, which `grep` would otherwise report. The log tail holds one `sandbox_mask` line for each request and never the 8 characters. Afterwards delete both secrets and erase the test chat. `postman-echo.com` stays approved in production until S10. This is the first Done-means line in SPEC.md.

  Result, 2026-11-29 on `wrangler dev` (`e9ee0f0`): all four pass. Command 1 printed `{"authenticated":true} [200]`, commands 2 and 3 showed `{{vault:echo-test}}`, and command 4 printed 0. No log line and no file in `.wrangler/state` holds the value.
  Result, 2026-11-30 in production (`ebbf71a`):
  - postman-echo.com was approved on the web card.
  - Commands 2, 3 and 4 pass, and the tail holds one `sandbox_mask` line per request. None of the 66 tail events holds the value's first 8 characters.
  - `/gzip` came back as plain JSON with the handle. Had the body still been compressed, the mask could not have read it, and the sandbox's `zcat` would have shown the raw value.
  - Command 1 printed `Bad Request [400]`. The production `pm-basic` held a placeholder, not Postman's login, and the owner chose not to rerun it. The audit row shows the secret was opened and sent. From a laptop, postman-echo answers 400 only for a header with no `Basic` scheme or a double space, and 401 for a wrong login. So the 200 with a real login is proved on `wrangler dev` only.
  - Both secrets were deleted and the test chat was erased. postman-echo.com stays approved.
- [x] Live, on `wrangler dev` only, because it approves three more hosts: approve `deb.debian.org`, `pypi.org` and `files.pythonhosted.org`. Ask the agent to install `python3-venv` with `apt-get`, make a venv, install `requests` with `pip`, and call `https://postman-echo.com/headers` with `x-token: {{vault:echo-test}}` from a Python script. `requests` from PyPI reads its own CA list and not the system bundle, so this may fail with a certificate error (inferred, not run). If it does, give each command `REQUESTS_CA_BUNDLE` and `SSL_CERT_FILE` set to `/etc/ssl/certs/ca-certificates.crt`, change D45 to say so, and run it again. Record which happened. This is the first run of `apt-get` and `pip` through the egress path. Result: apt-get installed `python3-venv`, and pip installed `requests` with no variable. `requests` then failed with `CERTIFICATE_VERIFY_FAILED` ("self-signed certificate in certificate chain"). With `REQUESTS_CA_BUNDLE` and `SSL_CERT_FILE` (`ebbf71a`, D45) it printed `200 {{vault:echo-test}}`. So yes, it needed the two variables.
- [x] Perf: store a note secret `perf-test` with a random value for `https://speed.cloudflare.com` and approve that host. Run `curl -s -o /dev/null -w '%{time_total} %{size_download}' "https://speed.cloudflare.com/__down?bytes=10485760" -H "x-token: {{vault:perf-test}}"`. From a laptop on 2026-11-30 the endpoint returned exactly 10,485,760 bytes in 0.68 s. Measure production first, five runs, and read the `sandbox_mask` line of each. The local figure is 14 to 24 ms for 20 MiB of masking alone. Report the total, the read time and the mask time, and say which part limits the total. Fail: a mask time over 2 s at the median, or any memory error. Then run three of these at once, locally, and record whether the isolate stays up. Delete `perf-test` afterwards. `speed.cloudflare.com` stays approved in production until S10.

  Result, production, 2026-11-30 (`ebbf71a`), five runs one after another:
  - Total: median 0.530 s, range 0.493 to 0.620 s. The first byte reached the sandbox at a median of 0.499 s, so the copy into the container took about 30 ms.
  - Read time from the `sandbox_mask` lines: 0 to 15 ms. Fetch and read together, from the `sandbox_egress` line: 51 to 89 ms.
  - Mask time: `maskMs` reads 0 every time, because the production clock moves only on I/O. So it is taken from the tail's `cpuTime` for each `UserAgent` call: median 415 ms, range 371 to 427 ms. That covers converting 10 MiB to characters, the mask, and converting back.
  - An earlier set of five gave the same picture: CPU 376 to 444 ms and totals 0.502 to 0.608 s. One of its times was blanked by the chat's redaction filter, so the second set is the one reported.
  - What limits the total: CPU in `UserAgent`, about 400 of the 530 ms (inferred from `cpuTime`). Production cannot time conversion and regex apart. Locally the whole mask step took 228 to 268 ms per 10 MiB, against 14 to 24 ms for the regex alone on 20 MiB, so the conversion is likely the larger part.
  - Pass: even with all of the CPU counted as mask time, 0.42 s is under the 2 s line. No memory error.
  - Locally, three at once each returned 200 and 10,485,760 bytes, and the isolate stayed up. Read took 223, 2,461 and 2,473 ms; mask took 241, 268 and 228 ms.
  - `perf-test` was deleted. speed.cloudflare.com stays approved.
- [x] Risk: the mask misses a value that an origin returns in a form it does not know, such as an HTML entity, UTF-16 text, or a value inside a compressed file. README Limits lists the forms the mask knows. More risks that the review of S9c found: Result: three 10 MiB responses masked at once kept the local isolate up (Perf), so neither fallback was needed.
  - A request that carries a secret waits for the whole response. A streaming API shows nothing until it ends. A response over 10 MiB fails, which includes a `git clone` of a private repository of that size.
  - Whether git's HTTPS transport can send a handle in a header that GitHub accepts is not tested. D37 rejects rebuilding Basic auth. A note that holds the whole `Basic` header value works for `curl`, which the first Live command checks.
  - A request with `Range` and a handle gets the whole body with 200, so a download with a secret cannot resume.
  - Each use writes an `audit` row, and so does each refused use. A script that calls an API in a loop grows the table by one row per call.
  - One 10 MiB response holds about 40 MiB while it is masked: the bytes, the characters, the masked text and the bytes that go back (estimated, not measured). Three at once could pass the 128 MB limit of the isolate. The Perf run checks it. If it fails, mask one response at a time or lower the limit, and say which.
  - An origin that has the value can return it later, in a response to a request with no handle. That response is not masked. The origin list is the owner's trust in the origin (D13).
  - A handle anywhere but a header value, such as a URL or a body, is sent as plain text. The origin then sees the handle and answers 401.

## S9e. Ports

- [ ] Depends on: S9c, and on open decision 10. The owner adds a proxied `AAAA * 100::` record on the preview domain before the push.
- [ ] Files: `wrangler.jsonc` (`PREVIEW_DOMAIN`, a route `*.<domain>/*`, `workers_dev: true`), `src/worker.ts`, `src/sandbox/user-sandbox.ts`, `src/agent/sandbox/ports.ts`, `src/agent/db.ts`, `src/agent/user-agent.ts`, `src/agent/tools/sandbox.ts`, `src/agent/harness.ts`, `README.md`, `test/sandbox-ports.test.ts`, `test/sandbox/ports.test.ts`.
- [ ] Change: `sandbox_expose_port` takes a port, stores a random 160-bit token for the current session in `sandbox_ports`, and returns `https://<token>.<PREVIEW_DOMAIN>/`. The manifest leaves the tool out when `PREVIEW_DOMAIN` is empty.
- [ ] Change: `src/worker.ts` checks the hostname first. A request for a preview hostname never reaches the app's routes. The Worker finds the owner's user id as `scheduled()` does, asks `UserAgent` for the token's port and session, then calls `UserSandbox.fetch`, which returns `container.getTcpPort(port).fetch(request)`. An unknown token returns 404. A stopped sandbox or an ended session returns 503. A preview request resets the idle alarm.
- [ ] Result: the agent starts a web server in the sandbox and sends a link that opens in the owner's browser.
- [ ] Unit, default pool: a token maps to its port only while its session is open. A request for `/api/me` on a preview hostname goes to the sandbox and never to the session check. A request on the app's hostname is never routed to the sandbox. `sandbox_expose_port` is absent with no `PREVIEW_DOMAIN`.
- [ ] Unit, container pool: a background `python3 -m http.server 8000 --bind 0.0.0.0` answers through `fetch`. A WebSocket upgrade passes through.
- [ ] Live, in production: ask the agent to serve `/workspace` on port 8000 and to share it. Open the link in a browser with no session. In the page's console, run `fetch("https://<the app's hostname>/api/me", { credentials: "include" })`. Stop the sandbox and reload. Pass: the link shows the directory listing. The `fetch` does not return the owner's email. The reload returns 503.
- [ ] Perf: `curl -s -o /dev/null -w '%{time_starttransfer}'` on the preview link, five runs, with the sandbox running. Measure first and record it here. Fail: over 1 s at the median.
- [ ] Risk: the route `*.<domain>/*` takes every subdomain of that domain that has no more specific route. Universal SSL covers only the first level of subdomains. A link works for anyone who has it until the session ends.

## S10. Activity page, README, deploy button

- [ ] `/activity` lists audit rows, pending approvals, routines, browser tasks, and sandbox sessions, and never a secret.
- [ ] `/activity` lists the sandbox's allowed hosts with a remove button, and its open ports. It closes a session row when `UserSandbox.status()` reports no running session.
- [ ] The README covers every secret, token scope, and limit.
- [ ] Live: the Done-means walk in SPEC.md.
- [ ] Perf: the page loads in under 500 ms with 10,000 audit rows.
- [ ] Risk: the deploy button has built a Dockerfile container for Cloudflare's own Sandbox templates, but not for this repo.

## Open decisions for the owner

1. The origin list as the approval (D13), or a tap for every login.
2. `send_message` reaches only the owner. Recommendation: accept it.
3. Gmail label changes and calendar edits need a wider Google scope. Recommendation: decide after a week of use.
4. A message waits while a browser task runs. Recommendation: keep it.
5. The browser worker uses GPT-6.2 Sol, the same model as chat. Recommendation: try a smaller model.
6. Tool calls in the chat. Recommendation: show the tool name and status only.
7. Syntax highlighting. Recommendation: skip it.
8. Brand fonts and colors. Recommendation: keep the shadcn defaults.
9. The chat lags one frame behind new messages. Recommendation: accept it.
10. Where previews are served (D43). Recommendation: a wildcard hostname on a Cloudflare domain that serves no other site. The domain added for Email Service works when it has no website. The other choices are a path on `workers.dev` that breaks most built apps, or no ports at all.
11. Which hosts start out allowed (D36). Recommendation: none. The other choice approves the package registries in advance: `registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org`, and `deb.debian.org`.
12. The instance size. Recommendation: `basic`, at most about $0.03 for each hour the sandbox runs, with a stop after 10 idle minutes. `standard-1` has 1/2 vCPU and 4 GiB for about $0.07.
13. `UserSandbox` keeps the record of its last save (D41). Recommendation: accept it, and add that exception to the first rule in SPEC.md.
14. What happens when a save keeps failing (D48). Recommendation: stop the container after 6 hours and tell the owner that the work since the last good save is lost. The other choices are to keep the container running at about $0.03 an hour until a save works, or to stop at the first failure.
15. A save record that cannot be restored blocks every start (found in S9b). `BACKUP_NOT_FOUND` and `BACKUP_INTEGRITY` fail the same way on each try. Recommendation: start with an empty `/workspace`, tell the owner once that the saved files could not be restored, and leave the object in R2. The other choice leaves the sandbox unusable until someone edits the stored record by hand.

## Unproven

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
- A command in a deployed container inherits only `PATH`. Locally it inherits the environment of PID 1 (S9a). Production on 2026-11-29 confirmed it. `env` printed `PATH`, the `HOME=/root` that `exec` passes, and bash's own `PWD`, `SHLVL` and `_`. It printed no image `ENV` line (`NODE_VERSION`), no `HOSTNAME` and no `CLOUDFLARE_*`. Locally the same command also printed the image's `ENV` and workerd's `CLOUDFLARE_*` placeholders, and no Worker secret.
- CI builds and pushes the sandbox image, and the token's scope is enough (S9a). Proved by run 46267147986, which pushed `pi-durable-personal-agent-usersandbox-sandbox` and created the container application.
- Production times for a save and a restore (S9b). S9a measured the cold start: 247 ms median after a stop, and 8.4 s for the first start after the deploy. Measured on 2026-11-29 for 100 MiB of random data: save median 1,931 ms (1,173 to 2,668 ms), restore median 1,149 ms (939 to 1,220 ms), five runs each from Workers Logs. A tiny workspace saved in 421 to 561 ms and restored in 84 to 87 ms. What limits them is not profiled.
- A foreground command that leaves a child holding its output returns in production (S9b). Locally it returned after 2.2 s. Production showed it does not: `sleep 300 & echo started` took 300,095 ms on `0ad312d`. With output sent to a file it took 235 ms on `da830f9`, and a container test pins it under 5 s.
- `ExecProcess.kill(15)` delivers signal 15 to `timeout` in the container (S9b). Shown in the container pool, locally and on the Ubuntu CI runner: `stop()` during `sleep 300` returns within 10 s and the command exits 143. A probe saw 143 about 80 ms after the kill. Not run in production, where no stop has yet landed on a running command.
- An alarm that keeps retrying holds off the 30-minute inactivity timeout (S9b). Still unproven. A container test shows that a failed save keeps the container and sets the next alarm, but no production save has failed, so nothing has watched a container outlive 30 minutes on retries alone.
- The intercepts and the inactivity timeout survive a real deploy. Locally an abort kept the intercepts and a `wrangler dev` reload dropped them (S9c). Production on 2026-11-29 showed it for the intercepts. While a container ran, rerunning the deploy job moved the Worker from version `85320003` to `ff432fa4`. The next command found the same container: it read the file with no restore. On the new version, `example.com` forwarded with 200 and `www.iana.org` got 403. The inactivity timeout survived as well. Ten minutes after that command, at 16:10:49, version `ff432fa4` logged `sandbox_save` (407 B, 594 ms) and `sandbox_stop` reason `idle`.
- A raw TCP connection carries no data in production. Locally the connect succeeded and no byte passed (S9c). Production on 2026-11-29 showed it. A 30-byte read from `140.82.112.3:22` through `/dev/tcp` under a 6 s `timeout` returned 0 bytes.
- A save from a new `UserSandbox` instance works in production once the catch-all is registered (S9c). Locally it did, in one probe. Production on 2026-11-29 showed it. The idle alarm saved 407 B in 552 ms and stopped, and the next start restored the file (`beac44a`).
- Node, Python and git trust the intercept's CA with production's command environment, which is `PATH` plus what `exec` passes (S9c). The prototype showed it locally. Production on 2026-11-29 showed it. Node `fetch` and Python `urllib` got 200. `git ls-remote` reached the host and exited 128 with "repository not found". None reported a TLS error.
- The runtime hands `UserAgent` a decoded body for a `gzip` or `br` response from a real origin, so the mask reads plain text (S9d). Proved for `gzip` in production on 2026-11-30 and on `wrangler dev`. The `/gzip` answer held the handle in plain JSON, and its `sandbox_mask` line counted 265 bytes, the decoded size. Had the body still been compressed, the mask could not have read it, and the sandbox's `zcat` would have printed the raw value. `br` has not been run against a real origin.
- A response in a coding the runtime does not decode, such as `zstd`, reaches `UserAgent` still compressed (S9d). Still not run against a real origin. The review of S9d found that the runtime decodes only the exact lowercase labels, so `GZIP` arrives raw. D49 now compares the label exactly. Unit tests show that `zstd`, `GZIP` and `gzip, br` each return 502 with no body.
- `requests` from PyPI reaches an approved host through the intercept (S9d). Shown on `wrangler dev` on 2026-11-30, only after each command got `REQUESTS_CA_BUNDLE` and `SSL_CERT_FILE` (D45). Before that, it failed with `CERTIFICATE_VERIFY_FAILED`. `apt-get` and `pip` worked without them. Not run in production, where no package host is approved.
- Three 10 MiB responses to requests with a secret, masked at once, stay under the isolate's 128 MB (S9d). On `wrangler dev`, three at once each returned 200 and 10 MiB, and the isolate stayed up. Not run in production. Whether local workerd enforces the 128 MB limit was not checked, so production may still differ. Five in a row in production raised no memory error.
- The wildcard route and Universal SSL serve a preview hostname on the owner's domain (S9e).
