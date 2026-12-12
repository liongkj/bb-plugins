# BB Cloudflare Think

BB plugin for developing Cloudflare Project Think agents (`@cloudflare/think`).
It checks a project for common Think misconfigurations, reads local agent state
and traces that `wrangler dev` writes, and ships version-pinned Think docs as an
agent skill.

It can also connect a Cloudflare account to read deployed agents: remote turn
traces, Durable Object namespaces that host agents, and Agent Memory (see
[Cloudflare account](#cloudflare-account)).

Everything is read-only, and nothing in the project is written, including the
SQLite `-wal` and `-shm` side files. A database without a write-ahead log is
opened with `immutable=1`. A live WAL database is read through its existing
`-shm` with `readonly_shm=1`. When the `-shm` is missing, the database and its
`-wal` are copied to a temporary directory and the copy is read. Every path is
resolved on the thread's host. A target must be a directory inside the thread's
environment path, one of its additional paths, or its working directory. Agent
tools refuse to read when the thread has no environment directory. Symlinks are
resolved before that check, for the target, `--persist-to`, the state directory,
each Durable Object class directory, each `.sqlite` file, the trace stores and
`package.json`. A link that points outside is refused or skipped.

- `doctor` checks the Think version, Wrangler config (Durable Object bindings,
  migrations, `compatibility_flags`), agent class exports, and common
  mistakes. Error findings exit 1.
- `state` lists the agent Durable Object stores under
  `.wrangler/state/v3/do` (or `--persist-to`). With `--agent`, it shows one
  agent's messages, context blocks, scheduled jobs, compactions, task runs and
  Think config.
- `trace` groups recorded spans into turns: the chat turn with its model calls,
  tool executions and persist step.
- `docs` prints the bundled reference topics. `docs check` compares the
  installed `@cloudflare/think` with the version the references were pinned to.

Output is bounded. Human output is truncated at 60,000 characters, and lists and
turns take `--limit`. A single agent snapshot and a trace read each stay within
a 4 MiB budget and report when they leave items out. Every command accepts
`--json`, and errors under `--json` come back as an `{ "error": { code,
message, hint } }` envelope with exit code 1.

## Install

```sh
npm install
npm run check
npm test
npm run build
bb plugin install .
```

## Use

```sh
bb think doctor [path]
bb think state [path] [--agent <name|file>] [--persist-to <dir>] [--limit 50] [--messages 50]
bb think trace [path] [--instance <name>] [--limit 5]
bb think docs [topic]
bb think docs check [path]
```

`path` defaults to the thread's working directory. `--host` routes the command
to another BB host. Without a thread, commands run on the primary host.

Agents get three tools that wrap the same calls: `think_doctor`, `think_state`
and `think_trace`. With a Cloudflare connection, they also get
`think_remote_trace`, `think_deployed` and `think_memory_recall`. The `cloudflare-think` skill is added to agent threads. It
links the reference pages under `skills/cloudflare-think/references/`.

## Cloudflare account

```sh
printf '%s' "$CF_API_TOKEN" | bb think connect --token-stdin [--account <account id>]
bb think connect status
bb think trace --remote [--worker <script>] [--agent <Class>[/<instance>]] [--since 1h] [--limit 5]
bb think deployed [--worker <script>] [--all] [--objects]
bb think memory [profiles <ns> | list <ns> <profile> | get <ns> <profile> <id> | recall <ns> <profile> <question> | summary <ns> <profile>]
bb think disconnect
bb think connect --mcp
```

Create a read-only, account-scoped token at
https://dash.cloudflare.com/profile/api-tokens. These are the minimum
permissions; any one of the listed options is enough:

| Command | Permission |
| --- | --- |
| `connect`, `connect status` | none beyond a valid, active token |
| `trace --remote` | Account › Workers Observability › Read, or Workers Metadata Read-Only |
| `deployed` | Account › Workers Scripts › Read, or Workers Metadata Read-Only |
| `memory …` | Account › Agent Memory › Write. Cloudflare defines no read-only Agent Memory permission, and the account must be in the private beta. |

The token is a secret plugin setting: a 0600 file on the bb server. It is never
stored in bb.db and never sent to hosts, the app, logs, CLI output or agent
tool output. Cloudflare is called from the plugin server only. There is one
token per bb server, shared by every user and thread, so use a read-only
token for a single account.

`trace --remote` reads the Workers Observability agent traces API (beta). The
Worker needs `observability.traces.enabled` and `observability.agents.enabled`,
and traces are kept for 7 days. That API returns only `invoke_agent`, `chat`,
`execute_tool` and `tool_approval` spans. The output names what a local trace
has that the remote one lacks: `chat_turn`, `persist_*`, storage ops and logs.

`connect --mcp` prints the `bb mcp-gateway` commands to add Cloudflare's
official MCP servers (`https://mcp.cloudflare.com/mcp` and
`https://agents.cloudflare.com/mcp`) and sign in to them with OAuth. The plugin
SDK cannot add MCP connections itself.

Every remote contract was built from Cloudflare's OpenAPI schema and docs and
tested against mocked responses. None of it has been run against a live
account (UNVERIFIED-LIVE). Details:
`skills/cloudflare-think/references/cloudflare-account.md`.

## Docs

Refresh the pinned references with `npm run refresh-docs`. That updates
`docs-snapshot.json`.

`.research/` contains working notes and is excluded through `.npmignore`.
Delete it before committing, because a git install would include it.
