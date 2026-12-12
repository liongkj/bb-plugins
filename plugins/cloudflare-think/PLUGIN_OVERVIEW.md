## Inspect Think agents locally

Cloudflare Think helps you build agents with `@cloudflare/think`, using the
`cf` CLI and `cloudflare.config.ts`. Check a project before you deploy it:

```sh
bb think doctor
```

The check covers the Think version and its peers, the Durable Object exports
and bindings in `cloudflare.config.ts`, compatibility flags, agent exports,
declared schedules, and deprecated or removed Think, Agents SDK and AI SDK
APIs, each with its replacement. A project that still uses a Wrangler config
is checked as a legacy Wrangler project, and the plugin points to
`cf migrate` without running it.

After `cf dev` (or `wrangler dev` in a legacy project), read what an agent
stored and how its turns ran:

```sh
bb think state --agent my-agent
bb think trace --limit 5
```

`bb think docs` lists the bundled reference topics. `bb think docs check`
reports when the installed Think version differs from the pinned version of
those references.

## Agent tools

Agents get `think_doctor`, `think_state` and `think_trace` for the local
project, and `think_remote_trace`, `think_deployed` and `think_memory_recall`
for deployed agents. The three remote tools are always offered; until a
Cloudflare token is connected they make no request and tell the agent to ask
you to connect. The `cloudflare-think` skill gives agents version-pinned Think
references, cf-first project guidance and a deprecation list.

## Deployed agents

To look at deployed agents, connect a read-only Cloudflare API token from
your terminal:

```sh
printf '%s' "$CF_API_TOKEN" | bb think connect --token-stdin
bb think deployed
bb think trace --remote --since 2h
bb think memory recall <namespace> <profile> "what does the user like?"
```

`bb think connect status` shows what the token can read, and
`bb think disconnect` deletes it. The token stays on the bb server and is
never shown.

The plugin adds Cloudflare's sign-in-free docs MCP servers to agent sessions
(turn this off with the `docsMcp` setting). `bb think connect --mcp` shows how
to add Cloudflare's API MCP server in Settings → MCP connections.

## Requirements

- Node 22.13 or later on the machine that holds the project, for `node:sqlite`.
- For deployed agents: a Cloudflare account and an API token. Remote traces
  need traces enabled in the Worker's observability settings.
- Agent Memory is in private beta and needs a token with Agent Memory Write;
  the plugin only reads.

The plugin is read-only. Locally, it only reads directories inside the
thread's environment or working directory, on the thread's host.
