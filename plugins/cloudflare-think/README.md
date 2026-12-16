# BB Cloudflare Think

BB plugin for developing Cloudflare Project Think agents (`@cloudflare/think`).
It checks a project for common Think misconfigurations, reads the local agent
state and traces that the dev server writes, and ships version-pinned Think
docs as an agent skill.

It can also connect a Cloudflare account to read deployed agents: remote turn
traces, Durable Object namespaces that host agents, and Agent Memory. Sign in
with `bb think login`, or store an API token for CI (see
[Cloudflare account](#cloudflare-account)).

## Projects: `cf` first, Wrangler as legacy

The plugin and its skill treat the `cf` CLI (1.1.0 or later), a
`cloudflare.config.ts` and the `.cloudflare/state/v3` dev state as the default:

- New projects: `cf init`, then `cf dev`, `cf workers types`, `cf build` and
  `cf deploy`. The skill never tells an agent to create a Wrangler config
  (`references/cf-projects.md` has a verified minimal Think config).
- `doctor` reads `cloudflare.config.ts` as text (it never runs it) and checks
  the `worker.exports` Durable Object entries, the `worker.env` bindings,
  `compatibilityFlags`, `worker.observability.traces`, the `cf` dev
  dependency, `"type": "module"`, and whether `tsconfig.json` includes
  `.cloudflare/types`.
- A project with a Wrangler config and no `cloudflare.config.ts` is a legacy
  Wrangler project. It is still read and checked with the `wrangler.*` rules,
  and keeps using Wrangler for dev, build and deploy. `doctor` notes that
  `cf migrate --dry-run`, then `cf migrate`, can move it; the skill runs them
  only when the user asks. When both configs exist, `cloudflare.config.ts`
  wins and `doctor` warns that the Wrangler config is ignored.
- `doctor` also warns about deprecated and removed Think, Agents SDK and AI SDK
  APIs (`source.api.deprecated`, `source.api.removed`,
  `source.import.deprecated`) and names each replacement. The full list is in
  `skills/cloudflare-think/references/deprecations.md`.

## Read-only access

Everything is read-only, and nothing in the project is written, including the
SQLite `-wal` and `-shm` side files. A database without a write-ahead log is
opened with `immutable=1`. A live WAL database is read through its existing
`-shm` with `readonly_shm=1`. When the `-shm` is missing, the database and its
`-wal` are copied into the host's per-worker temporary directory, the copy is
read, and it is deleted afterwards (bb also removes that directory with the
worker).

Every path is resolved on the thread's host. A target must be a directory
inside the thread's environment path, one of its additional paths, or its
working directory. Agent tools refuse to read when the thread has no
environment directory. Symlinks are resolved before that check, for the
target, `--persist-to`, the state directory, each Durable Object class
directory, each `.sqlite` file, the trace stores and `package.json`. A link
that points outside is refused or skipped.

Local state is found in this order:

1. `.cloudflare/state/v3` next to the nearest `cloudflare.config.ts` (searched
   upward, never above the allowed root), written by `cf dev`;
2. `.wrangler/state/v3` in the project, written by a legacy `wrangler dev`;
3. with `--persist-to <dir>`, only `<dir>/v3` (`cf dev -- --persist-to <dir>`,
   or legacy `wrangler dev --persist-to <dir>`).

Both dev servers use the same layout under `v3`: Durable Object SQLite files
in `do/<worker>-<Class>/`, and the trace store in
`observability/miniflare-wobs-trace-store/`. Local traces under `cf dev` were
observed with `worker.observability.traces` enabled in `cloudflare.config.ts`;
whether they appear without it is unverified.

## Requirements

- bb 0.52 or later. The host that holds the project needs Node 22.13 or later
  for `node:sqlite`.
- A Think project run with `cf dev` (or a legacy `wrangler dev`) for `state`
  and `trace`.
- Optional, for deployed agents: a Cloudflare account, and either a login
  (`bb think login`) or an API token. Agent Memory needs an account in the
  private beta and the `agent-memory.write` scope (or a token with Agent Memory
  Write).

## Install

```sh
npm install
npm run check
npm test
npm run build
bb plugin install .
```

`npm run build` runs `bb plugin build` from the pinned `bb-app` dev
dependency (0.52.0), so it does not need a running bb.

## Commands

```sh
bb think doctor [path] [--host <hostId>]
bb think state [path] [--agent <name|file>] [--persist-to <dir>] [--limit 50] [--messages 50] [--host <hostId>]
bb think trace [path] [--instance <name>] [--persist-to <dir>] [--limit 5] [--host <hostId>]
bb think trace --remote [--worker <script>] [--agent <Class>[/<instance>]] [--since 1h] [--limit 5]
bb think docs [topic]
bb think docs check [path] [--host <hostId>]
bb think deployed [--worker <script>] [--all] [--objects]
bb think memory [--limit 100]
bb think memory profiles <namespace> [--limit 100]
bb think memory list <namespace> <profile> [--session <id>] [--type <type>] [--limit 50]
bb think memory get <namespace> <profile> <id>
bb think memory recall <namespace> <profile> <question…> [--thinking low|medium|high] [--length short|medium|long]
bb think memory summary <namespace> <profile> [--session <id>]
bb think login [--memory] [--scopes '<scope …>'] [--account <account id>] [--reregister]
bb think login --code '<address>' | --code-stdin [--account <account id>]
bb think logout
bb think connect --token-stdin [--account <account id>]
bb think connect status
bb think connect --mcp
bb think disconnect
```

- `doctor` checks package and peer versions, the Worker config
  (`cloudflare.config.ts`, or a legacy Wrangler config), agent class exports,
  removed framework imports, deprecated APIs and declared schedules. Error
  findings exit 1.
- `state` lists the agent Durable Object stores. With `--agent` (alias
  `--instance`), it shows one agent's messages, context blocks, scheduled jobs,
  compactions, task runs and Think config.
- `trace` groups recorded spans into turns: the chat turn with its model
  calls, tool executions and persist step. `--agent` is an alias of
  `--instance`. `--worker` and `--since` need `--remote`, and `--remote`
  rejects a path, `--persist-to` and `--host`.
- `docs` lists the bundled reference topics or prints one. `docs check`
  compares the installed `@cloudflare/think` with the version the references
  were pinned to.

`path` defaults to the thread's working directory. `--host` routes the command
to another BB host. Without a thread, commands run on the primary host.

Output is bounded. Human output is truncated at 60,000 characters, and lists
and turns take `--limit`. A single agent snapshot and a trace read each stay
within a 4 MiB budget and report when they leave items out. Every command
accepts `--json`. Under `--json`, an error comes back on stdout as
`{ "ok": false, "error": { "code", "message", "hint" } }` (`hint` only when
there is one) with exit code 1.

## Agent tools and skill

| Tool | Same as |
| --- | --- |
| `think_doctor` | `bb think doctor` |
| `think_state` | `bb think state` |
| `think_trace` | `bb think trace` |
| `think_remote_trace` | `bb think trace --remote` |
| `think_deployed` | `bb think deployed` |
| `think_memory_recall` | `bb think memory recall` |

All six tools are always offered to agents. Until the user connects Cloudflare,
`think_remote_trace`, `think_deployed` and `think_memory_recall` make no
request and fail with `not_connected:` plus instructions for the user to run
`bb think login` in their own terminal (or, for CI, `bb think connect
--token-stdin`). They never ask for a code, a redirect address or a token in
chat.

The `cloudflare-think` skill is added to agent threads. It links the reference
pages under `skills/cloudflare-think/references/`.

## Settings

| Setting | Meaning |
| --- | --- |
| `oauthGrant` | Secret. The login's access and refresh tokens (one line of JSON), set by `login --code` and refresh, deleted by `logout` |
| `apiToken` | Secret. The Cloudflare API token, set by `connect --token-stdin` and deleted by `disconnect` |
| `preferredAuth` | `login` (default) or `token`: which credential remote commands use when both are stored |
| `accountId` | 32 hex characters, set by `login` or `connect` and shared by both |
| `accountName` | Display only, set by `login` or `connect` |
| `docsMcp` | Boolean, default on. Adds the sign-in-free Cloudflare docs MCP servers to agent sessions |

## Cloudflare account

### Settings page

Settings → Plugins → Cloudflare Think shows a **Cloudflare** section with one
row per stored method (Login, API token). Each row shows which one remote
commands use (Preferred), a status (Active, Expires in…, Needs sign-in again,
Missing permission …, Unchecked), the granted scopes and when it was last
checked. The row menu has Use for remote commands, Check now, Sign in again
(login only) and Remove (with a confirm; removing the login revokes it at
Cloudflare).

**Add account** offers:

- **Sign in with Cloudflare**: tick "Also allow Agent Memory" if needed, then
  Continue. bb opens the Cloudflare link (it is also shown with Copy). After
  you approve, the browser lands on a `http://127.0.0.1:8976/…` page that does
  not load, which is expected, including on a remote bb such as a
  `*.getbb.app` address. Copy the whole address from the address bar and paste
  it into the dialog before the 10-minute countdown runs out. A state
  mismatch, an expired link and a refused code (`invalid_grant`) each get
  their own message.
- **Use an API token**: paste a read-only token and, if it sees several
  accounts, the account id. It is checked exactly as
  `connect --token-stdin` checks it.

The page and the CLI share one code path; the page never receives a token, a
code or the PKCE verifier. Selecting one account among several logins has no
page control yet: use `bb think login --account <id>`. `docsMcp` stays in the
normal settings form below the section.

### Sign in from the terminal

```sh
bb think login            # prints a Cloudflare link; add --memory for Agent Memory
# open it, approve; the browser lands on http://127.0.0.1:8976/cloudflare-think/callback?code=…
# that page does not load. Copy the whole address and paste it:
bb think login --code '<the address>'     # or: pbpaste | bb think login --code-stdin
bb think connect status   # method, account, granted scopes, expiry, what works
bb think logout           # revokes the login at Cloudflare and deletes it
```

The login is an OAuth grant for Cloudflare's API MCP server
(`https://mcp.cloudflare.com`). The plugin registers itself there once as a
public client (Dynamic Client Registration, no client secret), uses PKCE S256
and a `state` check, and asks for these scopes:

| Scope | Used by |
| --- | --- |
| `offline_access`, `user:read`, `account:read` | always: refresh, `connect status`, picking the account |
| `workers-observability.read` | `trace --remote` |
| `workers-scripts.read` | `deployed` |
| `agent-memory.write` | `memory …`, only with `--memory` (Cloudflare has no read-only Agent Memory scope) |

Cloudflare's consent page lets you untick scopes; the plugin records what was
granted, and a command whose scope is missing names it. `--scopes` replaces the
optional scopes (the first three are always added). The link is valid for 10
minutes and works once; a newer `bb think login` replaces it. A pasted address
must carry the `state` of the latest attempt; `--code` also accepts the bare
code. Access tokens
last an hour and are refreshed automatically (refresh tokens rotate on every
use); the login lasts 30 days, then `bb think login` again.

The login's tokens are valid only at the MCP server, so remote commands run
through its `execute` tool (`cloudflare.request(...)`), not straight against
api.cloudflare.com. Why the address is pasted rather than caught automatically:
see DECISIONS.md (decision 30).

### API token (CI and headless servers)

```sh
printf '%s' "$CF_API_TOKEN" | bb think connect --token-stdin [--account <account id>]
bb think connect status
bb think disconnect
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

When both a login and a token are stored, the login is used unless
`bb plugin config cloudflare-think set preferredAuth token`. `disconnect`
removes only the token and `logout` only the login.

### Where credentials live

Both are secret plugin settings: a 0600 file on the bb server. They are never
stored in bb.db and never sent to hosts, the app, logs, CLI output or agent
tool output. Cloudflare is called from the plugin server only. There is one
connection per bb server, shared by every user and thread, so keep it
read-only and single-account. The pending login (PKCE verifier and state, 10
minutes) and the public client id live in the plugin's key-value storage. All
of this is separate from `cf`'s own login (`cf auth login`) and from the
`CLOUDFLARE_API_TOKEN` that `cf` and Wrangler read.

`trace --remote` reads the Workers Observability agent traces API (beta), and
traces are kept for 7 days. The Worker needs traces enabled: in
`cloudflare.config.ts`, `worker.observability: { traces: { enabled: true } }`,
then `cf deploy`. Cloudflare documents a further agent-traces opt-in,
`observability.agents.enabled`, only in Wrangler form; `cf` 1.1.0's typed
config has no `agents` key, so whether a `cf` deploy turns agent traces on is
unverified. That API returns only `invoke_agent`, `chat`, `execute_tool` and
`tool_approval` spans. The output names what a local trace has that the remote
one lacks: `chat_turn`, `persist_*`, storage ops and logs. For console logs of
a deployed Worker, use `cf observability tail --worker <name>`.

## MCP servers

- **Cloudflare API** (`https://mcp.cloudflare.com/mcp`, OAuth): add it in the
  bb app. Turn on Settings → Experiments → MCP connections, then add the URL in
  Settings → MCP connections. bb shows a sign-in card in the thread the first
  time an agent uses it. `bb think connect --mcp` prints the same steps plus
  the terminal alternative (`bb mcp-gateway add / sign-in / test`, where
  sign-in runs in the terminal).
- **Docs servers** (no sign-in): while `docsMcp` is on, the plugin itself adds
  `cloudflare_agents_docs` (`https://agents.cloudflare.com/mcp`) and
  `cloudflare_docs` (`https://docs.mcp.cloudflare.com/mcp`) to Claude Code,
  Codex and HTTP-MCP ACP agent sessions, from the next session start. Turn it
  off with `bb plugin config cloudflare-think set docsMcp false`.

The plugin does not contribute the OAuth server: the plugin SDK's MCP
contribution takes a URL and headers only and cannot run an OAuth sign-in.

Every remote contract was built from Cloudflare's OpenAPI schema and docs and
tested against mocked responses. None of it has been run against a live
account (UNVERIFIED-LIVE). Details:
`skills/cloudflare-think/references/cloudflare-account.md`.

## Docs

Refresh the pinned references with `npm run refresh-docs`. That updates
`docs-snapshot.json`.
