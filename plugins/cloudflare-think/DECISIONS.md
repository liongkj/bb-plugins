# Decision trail: cloudflare-think plugin

## Goal

Help a coding agent in bb build Cloudflare Think agents (`@cloudflare/think`). It should get accurate, version-pinned API knowledge, covering memory and third-party memory. It should also get the inspection tooling that Think's removed dev kit (`think studio/state/inspect`, dropped in 0.16.0) used to give.

**Done means:** `bb think doctor|state|trace|docs` give correct output on a real `wrangler dev` Think project. Doctor flags known breakages. Typecheck, tests and `bb plugin build` pass.

## Decisions

| # | Decision | Why | Evidence |
| --- | --- | --- | --- |
| 1 | Read `.wrangler/state` SQLite and the local trace store directly, with no change to the agent's code | A prototype compared four ways to see inside a running agent. WebSocket alone shows no context blocks, schedules or timings. A `@callable` helper requires editing the user's code. The local files show everything. | The prototype `think-proto` run against `wrangler dev` |
| 2 | Pin to `@cloudflare/think` 0.25.2 and `agents` 0.36.0, and warn outside that range | The table layouts and the trace attribute encoding are internal and can change | `bb think docs check`, doctor `think.version.unsupported` |
| 3 | Decode trace attributes as SQLite JSONB | miniflare's collector writes `jsonb(json_extract(value,'$.attributes'))` | `trace.test.ts` decodes `gen_ai.tool.name = set_context` from the fixture |
| 4 | Open DO files without a `-wal` with `immutable=1` | A plain read-only open would create `-wal` and `-shm` files next to workerd's database | `state.test.ts` WAL case |
| 5 | Re-implement the scheduled-task grammar to match `agents`' `parseDeclaredScheduleUnchecked` | Think only logs "continuing with degraded state" when a schedule is invalid, and the task never runs. The prototype hit exactly this. | `project-bad-schedules` fixture, 12 findings |
| 6 | Only `ai@7` is accepted | Think 0.20.0 dropped v6 because its bundled providers return v7 models | The installed package's peerDependencies and CHANGELOG |
| 7 | Restrict the host RPC to paths inside the thread environment or cwd | Keeps agent tools from reading arbitrary files on the machine | `server.test.ts`. Verified live: refused a path outside the environment. |
| 8 | Ship third-party and Agent Memory guidance as a documented `ContextProvider` adapter, marked UNTESTED | Think has no Agent Memory provider. Providers are duck-typed (`get`/`set`/`search`). Agent Memory is in private beta. | `references/memory.md` |
| 9 | Leave the frontend Studio panel for a later phase | Prove the backend data layer first | Not built |
| 10 | Store one Cloudflare API token per bb server as a `secret: true` plugin setting, written by `bb think connect --token-stdin` through `settings.experimental_set` | Secrets are stored as a 0600 file, never in bb.db, and never sent to the frontend. `--token-stdin` keeps the token out of argv. The SDK has no per-user settings, so the token is shared, and status and the docs say so. `bb.storage` was rejected because it is plain rows in a database. | `.research/bb-sdk-connect.md` §1-2. `server.test.ts`: "connect … stores the secret and never prints it", "disconnect deletes the secret" |
| 11 | Call Cloudflare only from plugin server code, never from the host entry or contract | The token must not cross host RPC to remote machines. A thread's machine network does not matter. `contract.ts` is unchanged. | `connection.ts` and `server.ts`. Every test asserts that the token never appears in stdout, stderr or `--json`, including when a Cloudflare body echoes it. |
| 12 | Without a connection, remote commands and tools refuse with `not_connected` before any request. Tool text tells the agent to send the user to `--token-stdin` and never to ask for the token in chat. | A missing token is a per-command state: local doctor, state and trace must keep working. `bb.status.needsConfiguration` would mark the whole plugin as broken. | `server.test.ts`: "without a connection … make no request" (0 fetch calls). Verified live on bb (below). |
| 13 | `trace --remote` reads the Workers Observability **agent traces API** (beta), not telemetry `/query`, and renders through the existing `formatTurns` plus an explicit "Not available from the remote API" list | That API returns the gen_ai span tree (`invoke_agent`, `chat`, `execute_tool`). The docs do not show `/query` returning span rows. `chat_turn`, `persist_*`, storage spans and logs are named as absent and are not faked. | `remote.test.ts` turn mapping. `server.test.ts`: "trace --remote renders deployed turns …" |
| 14 | `--agent` stays an alias of `--instance` on `trace`. With `--remote`, its value is `<Class>` (filtered by Cloudflare) or `<Class>/<instance>` (instance filtered locally). `--worker` and `--since` require `--remote`. `--remote` rejects a path, `--persist-to` and `--host`. | Keeps the existing local `trace --agent p2` working. Parser constraints catch mixed modes before any request. | `server.test.ts`: `--worker` without `--remote` fails, and `--remote --persist-to` gives `invalid_arguments` |
| 15 | `connect` checks the account against `GET /accounts`. If the token sees several accounts, it refuses and lists them, and nothing is stored until one is picked. | A silent pick of the first account would point every remote command at the wrong account. | `server.test.ts`: `account_required` with no secret stored, then success with `--account` |
| 16 | `connect status` probes one cheap read per capability (`yes`, `NO (denied)`, `unavailable`, `unknown`) instead of reporting permissions | Cloudflare has no API that lists a token's permissions. Status exits 1 when the stored token is rejected and reports the rejection instead of throwing. | `.research/cf-api.md` §1 "What a token can do". `server.test.ts` status test (revoked token, redacted echo). |
| 17 | Plan B (MCP sign-in) prints `bb mcp-gateway add / sign-in / test` commands and does not call an API | The plugin SDK has no surface for adding MCP connections or signing in. The builtin gateway's private RPC has no sign-in and would bypass the approval card. The command syntax was checked live with `bb mcp-gateway add/sign-in/test --help`. The deprecated observability and bindings servers are not offered. | `.research/bb-sdk-connect.md` §3, `.research/cf-api.md` §5 |
| 18 | Agent Memory: only the read operations, plus recall and summary, which are POSTs. A 403 or 404 carries the private-beta hint. Only one agent tool, `think_memory_recall`. | The docs define no read-only Agent Memory permission, so the token needs Agent Memory › Write. The plugin never writes. Recall runs LLM work on Cloudflare's side and is not retried on 5xx. | `remote.test.ts` memory test. `server.test.ts` memory test. |
| 19 | No network allowlist in the manifest | The manifest has no such field, because plugins are full trust. The built `dist/server.js` calls `api.cloudflare.com` directly. | `.research/bb-sdk-connect.md` §4 |

## How the work ran

The work ran as a workflow:
- three build units in parallel (docs and skill, doctor, state and trace readers);
- an integration step;
- three adversarial reviewers (correctness, security and contract, developer experience) reported 19 findings: 7 major, 12 minor;
- a fix pass reproduced each finding with a failing test, then fixed it. All 19 were fixed and none were rejected.

## Verification on the real artifact

- `npm run check` passes. `npm test` runs 62 tests and all pass. `bb plugin build` passes.
- Installed into bb from the local path and run inside `think-proto`:
  - `doctor` reports 0 errors.
  - `state --agent p2` shows the memory block "User likes tea.", 2 messages with the `set_context` call, and the `hourlyDigest` job.
  - `trace` shows 4 turns with model, tool and persist timings and token counts.
  - `docs check` reports `current`.
- `doctor` run live on each `fixtures/project-bad-*` exits 1 with the expected finding ids.

## Cloudflare connection (decisions 10-19)

- Built in two units: the API layer (`cloudflare.ts`, `remote.ts`, 28 tests) and the wiring (`connection.ts`, `server.ts`, `format.ts`, 7 server tests). The remote behaviour is UNVERIFIED-LIVE: no Cloudflare account was available, so every remote contract runs against fixtures synthesized from the OpenAPI schema (4.0.0) and docs. Each fixture names its source.
- Verified live on bb 0.52 after `bb plugin reload cloudflare-think`, while not connected:
  - `connect status` prints "Not connected" and the permission guide, and exits 0.
  - `deployed`, `trace --remote` and `memory recall … --json` fail with `not_connected`, exit 1, and print the dashboard URL and the `--token-stdin` command.
  - `connect --mcp` prints the gateway commands.

## Open

- I didn't call the agent tools (`think_doctor`, `think_state`, `think_trace`) from an agent turn. Unit tests cover them.
- The host needs Node ≥ 22.13 for `node:sqlite`.
- The Agent Memory adapter and the `fake-model` recipe are documented but untested.
- The frontend panel is not built yet.
- Remote: no live Cloudflare run. The riskiest assumption is where span attributes sit in a TelemetryEvent (`source`, then `source.attributes`, then top-level keys). Next to it is the status code for missing Agent Memory beta access, which is undocumented.
- `think_remote_trace`, `think_deployed` and `think_memory_recall` were not called from a real agent turn.
