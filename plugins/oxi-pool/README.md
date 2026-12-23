# OXI Pool

Open the chart icon at the bottom of the BB sidebar. Blue indicates quota consumed. The vertical marker tracks time elapsed since the start of the five-hour or seven-day window. Reset times use your local timezone. Active is the provider's current pool selection. In use means the account has requests in flight.

Requires BB 0.52 and OXI Account Pooler (`account-pool-balanced`, tested with 0.4.80). Reads its `status.get` RPC every 30 seconds while visible. Refresh reads the latest pool snapshot without forcing provider requests. A change to that RPC may require a plugin update.

Run `pnpm install` from the repository root. In this directory run `pnpm test`, `pnpm typecheck`, then `bb plugin build .`. Install with `bb plugin install .` on the BB server and verify with `bb plugin rpc call oxi-pool snapshot --json`. Optionally disable the built-in card with `bb plugin disable bb--provider-usage`. To switch back, enable that plugin and disable `oxi-pool`.
