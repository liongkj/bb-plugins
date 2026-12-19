Enable Account Pool Balanced and keep the builtin Account Pooler disabled.
Add Claude or Codex credentials, then inspect proxy routes and account quota:

```sh
bb plugin enable account-pool-balanced
bb pool account add --provider claude --login
printf '%s\n' "$CLAUDE_AUTH_CODE" | bb pool account login-complete --session <id> --code-stdin
bb pool account add --provider codex --login
bb pool account login-poll --session <id>
bb pool account add --provider claude --import
bb pool account add --provider codex --import
bb pool account add --provider grok --login
bb pool account login-poll --session <id> --provider grok
printf '%s\n' "$ANTHROPIC_API_KEY" | bb pool account add --provider claude --api-key-stdin [--label <text>] [--priority <n>]
bb pool account add --provider claude --api-key <key> [--label <text>] [--priority <n>]
bb pool account list [--json]
bb pool account remove <id>
bb pool account enable <id>
bb pool account disable <id>
bb pool account priority <id> <n>
bb pool account reorder <claude|codex|grok> <id>...
bb pool account role <id> <primary|reserve>
bb pool account cap <id> <early> <late>
bb pool account cap <id> off
bb pool account refresh <id>
bb pool status [--json]
bb pool routing <claude|codex|kimi|zai|opencode-go|neuraldeep|agy|cursor|devin|grok> [--off]
bb pool config
bb pool config set <anthropicUpstreamBaseUrl|codexUpstreamBaseUrl|grokUpstreamBaseUrl|switchThreshold|parentMode|routingStrategy|reserveDrainHours|restDays> <value>
bb pool token rotate --machine <id-or-name>
bb pool bypass <thread-id> [--off]
```

Claude `--login` starts a PKCE session, prints a browser URL and session ID,
then exits. Pipe the manual callback code to `account login-complete` with that
session ID within ten minutes. Grok `--login` requires the official Grok CLI with
`grok login --device-auth` support: it prints a device URL, code and session ID,
and `account login-poll --provider grok` waits for the server-side account. Codex `--login` prints a device verification
URL, one-time code, session ID, and an `account login-poll` command that waits
for authorization. The Claude code stays out of process arguments, and either
browser may be on a different machine from the bb server. Newly added or
enabled accounts are available without a plugin reload. With an
enabled account whose secret file remains readable and valid, matching Claude
Code, Codex or Grok sessions receive the pool route and a distinct secret token for
their machine. For Claude Code, the pool also sends the token as
`x-bb-account-pool-token` via `ANTHROPIC_CUSTOM_HEADERS` because the remote BB
proxy replaces `Authorization` with the machine's host key.
Codex receives `CODEX_OPENAI_BASE_URL` and the secret
`CODEX_POOL_AUTH_TOKEN`; bb applies them as in-memory app-server config.
Codex image generation and editing use the same authenticated pool route.
Tokens are never printed. `status` prunes tokens for unenrolled machines and
shows token timestamps plus recently routed threads whose machines need a
local Claude login before the pool can be disabled safely. Rotation keeps the
prior token valid for ten minutes. Agents should pipe API keys to
`--api-key-stdin`;
`--api-key <key>` is an unsafe compatibility form that exposes the key in
process arguments, shell history, and agent transcripts. Prefer `--import` for
an existing Claude Code login. The CLI Codex import path reads
`~/.codex/auth.json` on the bb server host. OAuth quota refreshes on add or
enable and every five minutes while an account is idle. Use
`bb pool account refresh <id>` to request an immediate refresh for one account.
Account tables add columns for observed model-family buckets; JSON status
exposes their utilization, reset, status, observation time, and source under
`familyWeekly`. Selection skips an account whose requested family is spent
while retaining it for other families. A present `metadata.user_id` account
UUID is aligned with the selected OAuth account. Use `bb pool config` to
inspect the full routing configuration and
`bb pool config set <key> <value>` to update one value. The upstream URL keys
are QA-only overrides; `switchThreshold` must be greater than 0 and at most 1.

Choose a strategy in **Routing** or run
`bb pool config set routingStrategy five-hour-first`. The CLI accepts four values.

- `sequential` (default) follows the priority order described below.
- `balanced` weighs unused weekly quota, time until reset, short-window usage
  and requests in progress.
- `five-hour-first` (**Use 5-hour mode first**) prefers the earliest upcoming
  5-hour reset within the best eligible tier. A reported 5-hour reset or an
  explicit 300-minute window takes precedence over unknown or past resets.
  Load balancing breaks ties and applies when no such reset is known.
- `smart-hybrid` (**Smart hybrid**) boosts the balanced score as unused
  5-hour quota approaches its reset. The multiplier is
  `1 + remaining quota fraction × elapsed time fraction`. For example, with
  75% left and one hour until reset, the multiplier is 1.6. It never exceeds
  2, so a busy account or one with little weekly quota can still lose to an
  account with a later reset. Expired windows and those missing a reset time
  or usage percentage receive no boost. Rest days affect weekly calculations
  only. Enable this mode with `bb pool config set routingStrategy smart-hybrid`.

Strategies govern new conversations and failover. Existing conversations
stay pinned while eligible. For assigned Claude and Codex proxy routes,
a disabled account or confirmed quota exhaustion can move the pin only to an
eligible account on the same profile ID and version. Check `bb pool egress status --json`
for the thread pin and account bindings if you see `POOL_EGRESS_UNAVAILABLE`.

Sequential routing starts with the lowest priority number for each provider.
Ties follow the order in which accounts were added. New conversations use the current
account until it reaches the switch threshold or fails. The pool then advances
to the next eligible account and wraps at the end. It keeps using that fallback
even when an earlier account recovers. Existing conversations stay pinned while
their account remains eligible. Short temporary rate limits wait on the same
account once; longer holds return Retry-After for pinned conversations while new
conversations can advance. A model-family limit detours only requests for that
family without moving the session's main pin or the provider cursor. The cursor
and session pins survive hub restarts. Session pins expire after 30 idle minutes,
and the pool retains the 4,096 most recently used pins.

Drag an account’s handle in Account Pooler settings (or focus the handle and use
Space, arrow keys, and Space again), or
`bb pool account reorder <claude|codex|grok> <id>...`, to set the complete order for
one provider. Include disabled accounts too. Reordering changes the next failover
sequence without moving the current account. `bb pool account priority <id> <n>`
sets an individual priority; the same operations are available through the
`account.reorder` and `account.setPriority` plugin RPCs.

For private, bounded attribution of natural forwarding requests and hold causes,
use `bb pool observations --json` (0.4.35+). See
[request observations](../../../docs/request-observations.md) for coverage,
identity provenance, retained-event rate counts and privacy/retention limits.
The command does not refresh quotas or make provider requests.
