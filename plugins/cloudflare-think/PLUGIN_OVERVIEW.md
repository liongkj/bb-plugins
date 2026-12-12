## Inspect Think agents locally

Cloudflare Think helps you build agents with `@cloudflare/think`. Check a
project before you deploy it:

```sh
bb think doctor
```

The check covers the Think version, Wrangler Durable Object bindings and
migrations, compatibility flags, and agent exports. After `wrangler dev`, you
can read what an agent stored and how its turns ran:

```sh
bb think state --agent my-agent
bb think trace --limit 5
```

`bb think docs` lists the bundled reference topics. `bb think docs check`
reports when the installed Think version differs from the pinned version of
those references. Agents can call the same checks with the `think_doctor`,
`think_state` and `think_trace` tools.

To look at deployed agents, connect a read-only Cloudflare API token from
your terminal:

```sh
printf '%s' "$CF_API_TOKEN" | bb think connect --token-stdin
bb think deployed
bb think trace --remote --since 2h
```

`bb think connect` lists the token permissions each command needs.
`bb think connect --mcp` prints the commands that sign you in to Cloudflare's
official MCP servers. The token stays on the bb server and is never shown.

The plugin is read-only. Locally, it only reads directories inside the thread's
environment or working directory, on the thread's host.
