# Think projects with the `cf` CLI

Hand-written for the cloudflare-think plugin, against `cf` 1.1.0 and the Cloudflare `cf` docs (developers.cloudflare.com/cf, fetched 2026-12-12). A Think prototype was migrated with `cf migrate` and run under `cf dev`. Rows marked **verified** were observed in that run. Everything else comes from the docs or the type declarations in `@cloudflare/config` and is marked UNVERIFIED.

`cf` is the default for every Think project. The generated pages in `references/` still show Wrangler. Translate them with [Translating Wrangler snippets](#translating-wrangler-snippets).

## Which CLI to use

| Project has | Use | Notes |
| --- | --- | --- |
| `cloudflare.config.ts` | `cf` | `cf dev`, `cf build` and `cf deploy` read only `cloudflare.config.ts` |
| Nothing yet (new project) | `cf` | [New project](#new-project) |
| `wrangler.jsonc` / `wrangler.json` / `wrangler.toml`, and no `cloudflare.config.ts` | Wrangler, as a legacy project | Cloudflare's rule: keep Wrangler for dev, build and deploy until the project is migrated. `cf` account and resource commands still work there. Offer `cf migrate --dry-run`, then `cf migrate`, only when the user asks to migrate |

Never create a Wrangler config file. Never hand-write `wrangler.config.ts`: `cf migrate` generates it for projects that keep the Wrangler bundler, and the format is experimental.

Without a `cloudflare.config.ts`, `cf dev`/`build`/`deploy` in a Wrangler project ask to run `cf migrate` in a terminal, and stop without changing files in CI or any other non-interactive run.

## New project

```sh
cf init my-agent            # new project; cf is added as a dev dependency
cd my-agent
npm install @cloudflare/think @cloudflare/computer agents ai zod
```

`cf init` creates a Vite-based project. A Think agent under the Vite bundler is UNVERIFIED for this plugin; the verified run used the Wrangler bundler that `cf migrate` keeps for plain Worker projects. If decorators such as `@callable` fail to build under Vite, add the `agents/vite` plugin next to the Cloudflare Vite plugin (`migration-0.16.md`).

`cloudflare.config.ts`, the minimal Think config (**verified** under `cf dev`, without the AI binding):

```ts
import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
	worker: {
		name: "my-agent",
		compatibilityDate: "2026-12-01",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint: "src/server.ts",
		observability: { logs: { enabled: true }, traces: { enabled: true } },
		env: {
			// Keep the env binding: routeAgentRequest finds agent namespaces by
			// scanning env for objects with idFromName().
			MyAgent: bindings.durableObject({ worker: "my-agent", exportName: "MyAgent" }),
			AI: bindings.ai(),
		},
		exports: {
			MyAgent: exports.durableObject({ storage: "sqlite" }),
		},
	},
});
```

- `src/server.ts` exports `MyAgent` and a default `fetch` that calls `routeAgentRequest` (see the API map in `SKILL.md`). Clients connect at `/agents/my-agent/<instance name>`: the env key `MyAgent` becomes `my-agent`.
- The env binding names this Worker itself (`worker: "my-agent"`). **Verified:** the `cf dev` banner shows it as `[not connected]`, but requests still reach the agent. `cf migrate` adds a note suggesting `ctx.exports` instead. Ignore it for agent classes: `routeAgentRequest` (agents 0.36.0, `agent-routing.js`) only sees namespaces in `env`.
- Keep `nodejs_compat`. A mock-model prototype also ran without it, which does not show that real Think agents can drop it.
- `AI: bindings.ai()` (Workers AI) is remote only. **Verified:** with it, `cf dev` needs a signed-in `cf` (`cf auth login`, run by the user) and otherwise exits after `Establishing remote connection...`. For offline runs and tests, return a `MockLanguageModelV4` from `getModel()` (`testing.md`) and leave the binding out.
- Types: `cf dev` regenerates `.cloudflare/types/index.d.ts`, and `cf workers types` writes the same file (**verified**). It declares `Env` from `cloudflare.config.ts` plus the runtime types. TypeScript skips dot-directories in globs, so list it in `tsconfig.json`: `"include": ["src", "cloudflare.config.ts", ".cloudflare/types"]`.

## Commands

| Task | `cf` | Legacy Wrangler |
| --- | --- | --- |
| Local dev server | `cf dev` (server arguments after `--`, for example `cf dev -- --port 8799 --persist-to .state`) | `wrangler dev` |
| Build | `cf build` (output in `.cloudflare/output/v1/`) | `wrangler deploy --dry-run` |
| Deploy | `cf deploy` (`--dry-run` needs no credentials) | `wrangler deploy` |
| Upload a version only | `cf workers versions create` | `wrangler versions upload` |
| Generate `Env` types | `cf workers types` | `wrangler types` |
| Stream logs | `cf observability tail --worker <name>` (NDJSON, needs Workers Logs on) | `wrangler tail <name>` |
| Set one secret | `cf workers secrets update <NAME> --worker <worker>` (prompts; in CI pipe the value with `--type secret_text`) | `wrangler secret put <NAME> --name <worker>` |
| Upload secrets with a version | `cf deploy --secrets-file <file>` (JSON or `.env` format) | `wrangler secret bulk` |
| Sign in | `cf auth login` (the user runs it; `cf` does not reuse a Wrangler login) | `wrangler login` |
| Migrate the config | `cf migrate --dry-run`, then `cf migrate` (only when the user asks) | |

`cf` command names and options were found with `cf cli search "<task>"` and checked with `--help`. Use the same route for anything not listed here; do not guess flags.

Local secrets for `cf dev` come from `.dev.vars` (Wrangler bundler, and Vite) or `.env` / `.env.local` (Vite, and Wrangler when there is no `.dev.vars`). Declare a required secret in `worker.env` with `bindings.secret()`; its value is never in the config.

### Running `cf dev` in a sandbox

`cf dev` runs Wrangler's dev server underneath. **Verified** in a sandbox with a read-only home directory: it needs `WRANGLER_LOG_PATH` (or `XDG_CONFIG_HOME`) pointed at a writable directory, and network access to `workers.cloudflare.com`. Without them it prints `EROFS` or `Unable to fetch the Request.cf object`, exits with `[object Object]` and never listens.

## Durable Object classes: `worker.exports`

`worker.exports`, keyed by class name, replaces the ordered Wrangler `migrations` list (UNVERIFIED beyond `storage: "sqlite"`, which ran):

| State | Declaration |
| --- | --- |
| Live class | `exports.durableObject({ storage: "sqlite" })` (`"legacy-kv"` only for old KV-backed classes; Think needs SQLite) |
| Deleted | `exports.durableObject({ state: "deleted" })` |
| Renamed | `exports.durableObject({ state: "renamed", renamedTo: "NewName" })`; `NewName` must be a live entry |
| Transfer in / out | `state: "expecting-transfer"` with `transferFrom` on the destination, `state: "transferred"` with `transferredTo` on the source |

- Lifecycle changes ship with `cf deploy`, not with a version upload, and cannot be rolled back.
- Keep a tombstone until a deploy reports it as stale. When switching from Wrangler `migrations`, declare every live class and do not copy renames or deletes that were already applied.
- `cf migrate` converts `new_sqlite_classes` into `exports.durableObject({ storage: "sqlite" })` (**verified** with cf 1.1.0, although the docs say it does not convert migrations). Check the generated `exports` against every live class anyway.
- Old-framework class names (`ThinkAgent_*`) stay exactly as deployed (`migration-0.16.md`). A rename is a `renamed` entry, never a new class name.

## Agent Memory

Binding (UNVERIFIED: checked against the `@cloudflare/config` types only):

```ts
env: { MEMORY: bindings.agentMemory({ namespace: "my-namespace" }) },
```

The namespace must exist before the deploy. Manage it with `cf agent-memory`: `create-namespace`, `list-namespaces`, `get-namespace`, `delete-namespace`, `list-profiles <namespace>`, `list-memories <profile> --namespace-name <ns>`, `get-memory`, `delete-memory`, `delete-profile`, `delete-session`, `recall <profile> --namespace-name <ns> --query …`, `remember`, `ingest`, `summary`. `recall`, `remember`, `ingest` and `summary` write data or run paid LLM synthesis: run them only when the user asks. The plugin's own `bb think memory` commands are read-only (`cloudflare-account.md`). The runtime API and an adapter for Think context blocks are in `memory.md`.

## Observability

In `cloudflare.config.ts`, `worker.observability` takes camelCase keys: `enabled`, `headSamplingRate`, `redactQueryString`, `issues: { enabled }`, `logs: { enabled, headSamplingRate, invocationLogs, persist, destinations }`, `traces: { enabled, headSamplingRate, persist, destinations }`. The config with `logs` and `traces` enabled ran under `cf dev`.

The agent traces API behind `bb think trace --remote` also needs the Worker to opt in with `observability.agents.enabled`. The `cf` 1.1.0 config types have no `agents` key, so whether a `cf` deploy can set it is UNVERIFIED. See `cloudflare-account.md` before relying on remote traces from a `cf` project.

## Local state and Local Explorer

`cf dev` keeps local data in `.cloudflare/state/v3` next to `cloudflare.config.ts` (`<dir>/v3` with `--persist-to <dir>`). **Verified:** the layout is the same as Wrangler's `.wrangler/state/v3`:

- `do/<worker name>-<Class>/<64-hex>.sqlite`: one file per agent instance, with all of Think's tables. Its `__miniflare_do_name` table maps the file back to the instance name. `metadata.sqlite` holds the alarms (`_cf_ALARM`).
- `observability/miniflare-wobs-trace-store/<hash>.sqlite`: the local trace store, with `spans` and `logs` tables and the same span names as under Wrangler (`invoke_agent`, `chat_turn`, `chat <model>`, `execute_tool <tool>`, `persist_*`, `durable_object_storage_*`). Most rows sit in the `-wal` file while the server runs.

Two ways to look at the same run:

- `bb think state` and `bb think trace` (or `think_state` / `think_trace`): Think-aware views of context blocks, the transcript, scheduled tasks and the `chat_turn` timeline. Use these first for agent behaviour.
- Local Explorer at `<dev server URL>/cdn-cgi/local/explorer`, with an OpenAPI API at `/cdn-cgi/local/explorer/api` (D1, R2, KV, Durable Objects, Workflows, local traces and logs): raw rows, other bindings, cron triggers. Use it for data the Think views do not show.

`cf <command> --local` reads `.cloudflare/state/v3` too, but only for some KV, D1, R2 and Flagship commands. There are no local Durable Object or Agent Memory commands.

## Translating Wrangler snippets

The generated pages, and most blog posts, show `wrangler.jsonc`. In a `cf` project, write the same thing in `cloudflare.config.ts`. Settings go under `worker`, bindings under `worker.env`:

| `wrangler.jsonc` | `cloudflare.config.ts` |
| --- | --- |
| `name`, `main` | `worker.name`, `worker.entrypoint` |
| `compatibility_date`, `compatibility_flags` | `worker.compatibilityDate`, `worker.compatibilityFlags` |
| `ai: { binding: "AI" }` | `AI: bindings.ai()` |
| `durable_objects.bindings` | `bindings.durableObject({ worker, exportName })` |
| `migrations` (`new_sqlite_classes`, `renamed_classes`, `deleted_classes`) | `worker.exports` ([above](#durable-object-classes-workerexports)) |
| `workflows` (for `ThinkWorkflow`) | `bindings.workflow()` plus `exports.workflow()` (UNVERIFIED for Think) |
| `agent_memory` | `bindings.agentMemory({ namespace })` |
| `vars` | `bindings.text()` / `bindings.json()` |
| `secrets.required` | `bindings.secret()` |
| `assets.binding` | `bindings.assets()` |
| `assets.not_found_handling`, `run_worker_first` | `worker.assets` with camelCase keys (`notFoundHandling`, `runWorkerFirst`) |
| `assets.directory`, `upload_source_maps` and other build fields | Build settings: `vite.config.ts` under Vite. Not in `cloudflare.config.ts` |
| `observability` | `worker.observability` (camelCase) |
| `triggers.crons` | `triggers.scheduled({ schedule })` |
| `env.<name>` and `--env` | `switch (ctx.mode)` and `--mode` |

For any other field, use the Configuration explorer (https://developers.cloudflare.com/cf/projects/config-explorer/) or `cf docs search "<field>"`. Commands translate with the [Commands](#commands) table.
