# Account egress profiles

## Prepared native execution

The server accepts an optional `execution` object in
`bb pool native configure <executor-json>`. It contains `runtimeId`, `gatewayId`,
`runtimeSha256` (64 lowercase hexadecimal characters) and `profile: {id, version}`.
The profile must already exist and support the executor host. The feature is
off by default. The hash covers the trusted executor's exact private preparation
manifest, including runtime files, toolchain, workspace, dedicated profile and
gateway.

Authenticated `/native/agy` requests receive a `binding` snapshot only for a
prepared executor. The snapshot uses schema `bb-account-pool/native-execution/1`
and includes leaseId, sessionId, executorId, accountId, hostId, runtime, gateway,
hash, profile, kind and server caller. Acquisition and heartbeat repeat the
usual admission checks. Catalog access grants no task rights. A slot with an
uncertain state stays reserved after restart or expiry. A busy executor cannot
be changed. The snapshot retains the original values even if labels change.

The trusted native launcher must check the grant against the prepared environment
before Popen and before sending. It must close the channel between prompts and
when the lease is lost. Client names, URLs and environment variables grant no
rights. The registry confirms the assignment only. It does not measure the
remote IP or verify that the official protocol works through CONNECT. A launcher
without the prepared environment must reject the server binding. The native
model and its tools must share one restricted environment. BB host networking
stays unchanged. The response omits secrets, profile paths and unlock data.
Live AGY, a separate keyring, remote transport and activation each require
separate operational validation.

## Central HTTP clients

Pooler selects an account for a new conversation using the configured routing
policy. For centrally routed Claude and Codex requests, the server looks up
the assigned profile in its own registry. Client headers and model names cannot
select a profile. Available quota checks and token refreshes use the same
transport. Guard, project restrictions, client assignments, opt-ins, quotas,
the shared queue and request pacing all continue to apply. Pooler still reads
quota headers and Retry-After on route failures.

Version 1 supports SSH LocalForward to an HTTPS CONNECT gateway. The endpoint
must be a loopback HTTP port without a password. The tunnel passes through the
model connection's TLS traffic. The trusted gateway on the node handles DNS
and public IPv4 resolution. IPv6, NO_PROXY bypasses and direct fallback are
disabled. The global BB environment stays unchanged. This server dispatcher
leaves tools, Git and package traffic on their existing routes.

Select a profile in the account card to see its version, supported hosts and
verification limits. The CLI also supports these operations.

- `bb pool egress status --json` lists the registry, bindings and pinned conversations.
- `bb pool egress configure <profile-json>` adds an immutable version.
- `bb pool egress bind <account-id> <profile-id> <version>` sets the profile for new conversations.
- `bb pool egress unbind <account-id>` restores the previous route for new conversations.

A profile contains id, version, label, node, hostIds, `transport=ssh-connect`,
`endpoint=http://127.0.0.1:19081`, `dns=remote`, `ipv4=true`, `ipv6=false`,
`failure=closed`, `expectedExit=["192.0.2.1"]` and `assurance=proxy-enforced`.
The expected exit is a configuration value. Pooler does not automatically test
node availability, the actual public address or the model response.

Pinned conversations keep their proxy profile and version across restarts,
profile edits, unbinding and the 30-minute session affinity timeout. A healthy
pin takes priority over routing scores.

If a pinned Claude or Codex account is disabled or has exhausted a provider
quota, the next request can move the pin to an eligible account with the
same provider, proxy profile ID and version. Matching URLs alone are insufficient.
The pool still checks project access, client purpose, schedule, caps and
authentication. Normal quota rules apply to the replacement. Guard, queuing,
cooldown and pacing checks apply before dispatch. The new pin survives restarts
and stays in place when the old account recovers.

Only an explicit quota rejection (HTTP 429 with confirmed quota exhaustion)
permits another attempt after dispatch. A temporary rate limit, authentication
error, proxy failure or interrupted stream cannot trigger this switch. If no
eligible account shares the pinned route, the pool keeps the pin and refuses
to send via another proxy or a direct connection.

The registry holds up to 4,096 decisions and 240 KiB of JSON, leaving room
under the SDK KV limit of 256 KiB. At capacity, new assigned CONNECT conversations
fail without direct fallback. Existing entries stay in place. Ordinary unassigned
traffic continues without using additional capacity. Before Pooler stops recording
snapshots for that traffic, it persists a block on new assignments. The block
survives restarts. To resume assignments, coordinate the end of old conversations
and prepare a fresh registry. There is no automatic reset.

Conversations started before a profile assignment retain their old route across
restarts. Only new conversations receive the new profile. Unassigned conversations
keep the normal selection and failover rules and stay unassigned even after
switching accounts. Other providers use no registry capacity and remain available
when it fills. Configuring a profile leaves providers, models, account enablement
and schedules unchanged.

Before rollout, obtain separate approval and check active operations. Finish
existing conversations on their original route. Test a new tunnel without
provider credentials, then assign it to one approved account. To roll back,
restore the default route for new conversations through the CLI and keep the old
transport running until pinned conversations finish. Pooler does not restart
automatically.

The official AGY client does not support this central transport. Its model
protocol and tool proxy inheritance remain unverified. Native admission and
sign-in stay unchanged and profile selection is unavailable. Native egress
support requires separate testing with the official client and an agreed
maintenance window.

## Per-account HTTP/HTTPS proxy

In the Claude or Codex account settings, enter a URL in **Account HTTP/HTTPS
proxy**. Basic authentication is optional. Pooler rejects SOCKS, URLs containing
a path, query or fragment, and IPv6 literals. The password stays out of status
responses, profile lists and the provider environment. The server saves it in
a separate file with mode 0600 inside a directory with mode 0700. To change a
password, save the new URL. This creates a new immutable profile. The old profile
must remain available until existing conversations finish.

The operator RPC `egress.proxy` accepts `{accountId, url}` and assigns the profile
to that account on the server host. Keep secret URLs out of CLI arguments and
chat. Select **Current Pooler route** to remove the assignment for new conversations.

Each request explicitly uses its assigned CONNECT transport. The server's
`HTTP_PROXY`, `HTTPS_PROXY`, lowercase equivalents and `NO_PROXY=*` cannot
override it or allow direct access. Proxy failure ends the request without
account switching or replay. VPN, Guard, project, quota and schedule checks
remain in force. HTTP and HTTPS in the URL describe the connection to the proxy.
Provider TLS certificates are verified as usual. The Pooler server resolves
the proxy hostname and passes the destination name to the CONNECT proxy.

### Launching Claude from BB

[Claude's network configuration](https://code.claude.com/docs/en/network-config#environment-variables)
covers optional HTTP/HTTPS proxies and Basic authentication. SOCKS is unsupported.
Lowercase environment variables take precedence.

In Pooler mode, the local Claude process receives `ANTHROPIC_BASE_URL` and a
separate `ANTHROPIC_AUTH_TOKEN` through BB's standard resolver at launch, resume
and model discovery, including on remote hosts. The server selects the account
after receiving the client request. Copying the account proxy URL into the
local process's `HTTP_PROXY` would redirect the connection to BB itself and
expose the password in `provider.env-resolved` events. Pooler sends the selected
account's settings directly to the CONNECT dispatcher for model requests, quota
checks and token refreshes.

This feature leaves direct Claude sessions outside Pooler, browser OAuth before
account creation, tool and MCP networking, local client telemetry and the Claude
background supervisor unchanged. These processes need their own host settings
and validation. Global user settings.json stays unchanged. Local network variables
for access to the BB server remain under host control.

Before connecting a new account, verify the proxy address and exit and send a
minimal live request through the proxy. A saved profile alone cannot confirm
connectivity, the exit country or account availability. VPN Guard still requires
its own authorization.
