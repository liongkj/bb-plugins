# Connecting a Cloudflare account

Hand-written for the cloudflare-think plugin. Every remote contract here comes from the Cloudflare OpenAPI schema (4.0.0) and docs and is **UNVERIFIED-LIVE**: no Cloudflare account was available when the plugin was built, so the plugin was tested only against mocked responses.

There are two independent ways to connect:

- **A. A plugin-owned API token.** Powers `bb think trace --remote`, `bb think deployed`, `bb think memory …` and the agent tools `think_remote_trace`, `think_deployed` and `think_memory_recall`.
- **B. Cloudflare's official remote MCP servers.** Uses OAuth through bb's MCP gateway and gives agents the whole Cloudflare API as MCP tools.

## A. API token

### Create the token

Create a **custom, read-only token scoped to one account** at https://dash.cloudflare.com/profile/api-tokens (Create Token › Custom token). Account API tokens (`cfat_…`, Manage account › Account API tokens, including older unprefixed 40-character ones) also work but need `--account`; without it an unprefixed account token is checked as a user token and fails with code 1000.

Minimum permissions per command (any one of the listed options is enough):

| Command | Endpoint(s) | Permission |
| --- | --- | --- |
| `connect`, `connect status` | `GET /user/tokens/verify` or `GET /accounts/{id}/tokens/verify`, `GET /accounts` | none beyond a valid, active token |
| `trace --remote`, `think_remote_trace` | `GET /accounts/{id}/workers/observability/agents/traces` and `…/traces/{traceId}/events` | Account › Workers Observability › Read, or Workers Metadata Read-Only |
| `deployed`, `think_deployed` | `GET /accounts/{id}/workers/durable_objects/namespaces` and `…/namespaces/{id}/objects` | Account › Workers Scripts › Read, or Workers Metadata Read-Only |
| `memory …`, `think_memory_recall` | `/accounts/{id}/agent-memory/…` | Account › Agent Memory › Write. Cloudflare defines no read-only Agent Memory permission, and the account must be enrolled in the private beta. |

Workers **Metadata Read-Only** covers both `trace --remote` and `deployed`. It does not grant access to script source, secret values or data stored in Durable Objects. Grant Agent Memory › Write only if you use `memory`. The plugin never writes memories, but the token could.

### Connect

The user runs this in their own terminal:

```sh
printf '%s' "$CF_API_TOKEN" | bb think connect --token-stdin [--account <32-hex account id>]
```

`--token-stdin` is rewritten by the `bb` CLI, so the token never appears in process arguments. `connect` does three things:
1. It verifies the token.
2. It lists the accounts the token can see and picks the only one, or the one given with `--account`. If the token sees several accounts, it refuses and lists them.
3. It stores the token and the account, then probes one cheap read per capability.

**Agents must never ask the user to paste a token into chat.** If a remote tool reports "not connected", tell the user to run the command above.

Other commands:

```sh
bb think connect               # without a token: prints this permission list and the dashboard URL
bb think connect status        # account, token status and expiry, and what the token can read; never the token
bb think disconnect            # deletes the stored token and account
```

`connect status` probes each capability with one request, because Cloudflare has no API that lists a token's permissions. Each capability shows as `yes`, `NO (denied)`, `unavailable` or `unknown`:
- `NO (denied)` means 401 or 403.
- `unavailable` means 404. For memory this usually means the account is not in the private beta, but the status code for that case is not documented.
- `unknown` means any other error.

### Where the token lives

- It is a `secret: true` plugin setting: a 0600 file under `<bb data dir>/plugins/cloudflare-think/secrets/`. It is never stored in bb.db and never sent to the app frontend.
- Only plugin **server** code reads it. Cloudflare calls run on the bb server, never on a thread's host machine, so the token never crosses host RPC.
- CLI output, `--json` output, agent tool output and error messages never contain it. Error text built from Cloudflare responses is redacted.
- There is **one token per bb server**, shared by every user, thread and machine of that server. On a shared bb, use a read-only token for one account.
- The settings page shows it only as set or not set. `bb plugin config cloudflare-think set apiToken …` also works, but it puts the token in argv, so prefer `connect --token-stdin`.

### What `trace --remote` can and cannot show

`trace --remote` uses the **agent traces API (beta)** of Workers Observability. The Worker must deploy with observability, traces and agent traces enabled.

cf project, in `cloudflare.config.ts`:

```ts
worker: {
	observability: { enabled: true, logs: { enabled: true }, traces: { enabled: true } },
}
```

The cf 1.1.0 config types have no `agents` key, so a cf deploy may not turn on agent traces. UNVERIFIED: if `trace --remote` finds no agent spans for a cf-deployed Worker, this is the likely cause. Check the cf docs (`cf docs search "observability agents"`) before adding a key the types do not have. Do not create a Wrangler config to work around it.

Legacy Wrangler project, in its existing Wrangler config:

```jsonc
"observability": { "enabled": true, "traces": { "enabled": true }, "agents": { "enabled": true } }
```

Retention is 7 days, so `--since` is capped at 7d. `--agent` takes a class name, which Cloudflare filters on as `gen_ai.agent.name`, or `<Class>/<instance>`, where the plugin filters the instance locally.

The API returns only agent spans: `invoke_agent`, `chat <model>`, `execute_tool <tool>` and `tool_approval`. Remote turns are therefore rooted at `invoke_agent`, and the output lists what is missing compared with local `bb think trace`:
- `chat_turn` spans
- `persist_*` steps
- `durable_object_storage_*` spans. The storage op count is 0 because it is not measured.
- console logs. For live logs from a deployed Worker, the user can run `cf observability tail --worker <name>` (legacy: `wrangler tail <name>`). It needs a signed-in cf, so suggest it; do not sign in.
- instance names, if neither `gen_ai.agent.id` (Think sets it to the Durable Object instance name on agent spans) nor `cloudflare.agents.session.name` is on the spans. `gen_ai.conversation.id` is the 64-hex Durable Object id and is shown as the session; `--agent <Class>/<instance>` matches either
- per-span token usage, if `gen_ai.usage.*` is missing. Trace-level totals are used where available.
- `cloudflare.agents.*` attributes

If a trace's spans cannot be read, the turn falls back to the trace summary and a note says so.

UNVERIFIED-LIVE assumptions:
- Span attributes are looked up in the event's `source`, then `source.attributes`, then in top-level keys. Where they really sit is not documented.
- The telemetry `POST /query` API, which might expose `chat_turn` and `persist_*` events, is not used. The docs do not show it returning span rows.

### `deployed`

`deployed` lists Durable Object namespaces whose class looks like an Agent or Think class: SQLite-backed, with a class name that contains think, agent, chat, assistant or bot. `--all` shows every namespace. `--objects` adds a sample of object ids. Only hex ids exist, since Cloudflare does not return instance names. This uses one request per namespace, for at most 20 namespaces.

### `memory` (Agent Memory, private beta)

Only the read operations the HTTP API defines are available:

```sh
bb think memory                                  # namespaces
bb think memory profiles <namespace>
bb think memory list <namespace> <profile> [--session <id>] [--type fact|event|instruction|task]
bb think memory get <namespace> <profile> <memory id>
bb think memory recall <namespace> <profile> <question…> [--thinking low|medium|high] [--length short|medium|long]
bb think memory summary <namespace> <profile> [--session <id>]
```

`recall` and `summary` are POST requests that run LLM synthesis on Cloudflare's side and may cost money. They are not retried on 5xx errors. A 403 or 404 comes back with a hint that the account may not be in the private beta.

### Errors

Errors come back as `PluginCliError` codes, or as tool error text starting with `Cloudflare:`:

| Code | Meaning |
| --- | --- |
| `not_connected` | No token stored |
| `account_required` | No account id stored |
| `token_required` | `connect` without a token |
| `cloudflare_unauthorized` | 401: invalid, expired or revoked token. Code 1000 means the wrong token type for the endpoint. |
| `cloudflare_forbidden` | 403: the hint names the missing permission |
| `cloudflare_not_found` | 404 |
| `cloudflare_rate_limited` | 429 |
| `cloudflare_unavailable` | 5xx |
| `cloudflare_network`, `cloudflare_timeout` | Network failure or timeout |

The client:
- times out each attempt after 20 s;
- retries a 429 while its Retry-After is at most 10 s;
- retries 5xx errors twice, for GET requests only.

## B. Cloudflare's official MCP servers (OAuth)

The bb plugin SDK can add HTTP MCP servers with fixed headers to some providers' agent sessions (`experimental_contributeMcpServers`), but it cannot run an OAuth sign-in, and these servers need one. So the plugin does not add them. `bb think connect --mcp` prints these commands for the user:

```sh
bb settings experiment mcpGateway true    # only if `bb mcp-gateway` is an unknown command (early access)
bb mcp-gateway add https://mcp.cloudflare.com/mcp --name 'Cloudflare API' --slug cloudflare
bb mcp-gateway sign-in cloudflare         # open the printed URL (valid 10 minutes) and approve on Cloudflare
bb mcp-gateway test cloudflare
bb mcp-gateway add https://agents.cloudflare.com/mcp --name 'Cloudflare Agents docs' --slug cloudflare_agents_docs
bb mcp-gateway test cloudflare_agents_docs
bb mcp-gateway add https://docs.mcp.cloudflare.com/mcp --name 'Cloudflare docs' --slug cloudflare_docs
bb mcp-gateway test cloudflare_docs
```

| Server | URL | Use |
| --- | --- | --- |
| Cloudflare API | `https://mcp.cloudflare.com/mcp` | The whole Cloudflare API through the Code Mode tools `search` and `execute`, plus `docs` and `whoami`. Covers agent traces, telemetry, Durable Objects and Agent Memory. OAuth, or a Bearer API token for CI. |
| Agents SDK docs | `https://agents.cloudflare.com/mcp` | Search of the Agents SDK documentation, including Think |
| Cloudflare docs (optional) | `https://docs.mcp.cloudflare.com/mcp` | Search of all developers.cloudflare.com documentation |

Notes:
- From inside a thread, `bb mcp-gateway add` shows the user an approval card. The first tool call that needs sign-in shows a sign-in card.
- Agents can request the same steps with the `bb_mcp_add_connection` and `bb_mcp_sign_in` tools, which also ask the user for approval.
- Do not add `observability.mcp.cloudflare.com` or `bindings.mcp.cloudflare.com`. Cloudflare has deprecated them in favour of `https://mcp.cloudflare.com/mcp`.
- Whether the two docs servers need sign-in is UNVERIFIED-LIVE. Run `test` after adding them.

Source: https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/ (fetched 2026-12-12).
