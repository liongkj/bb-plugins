# Migrating off the Think framework (removed in 0.16.0)

Source: `@cloudflare/think` CHANGELOG, 0.16.0 (https://github.com/cloudflare/agents/blob/main/packages/think/CHANGELOG.md). The table and the warning below are quoted from it; the cf notes under the table are this skill's.

Before 0.16.0, Think shipped a convention-driven framework: a Vite plugin, a generated Worker entry and virtual modules, a `think` CLI, Studio, framework helpers, server-entry helpers, and the `create-think` scaffolder. 0.16.0 removed all of it. Think remains an explicit runtime: you write the Worker entry, export each class, and declare bindings and Durable Object classes yourself. The changelog says `wrangler.jsonc`; this skill uses `cloudflare.config.ts` and the cf CLI (`cf-projects.md`). A project that already deploys with a Wrangler config can keep it until the user asks to move to cf.

If you only use the `Think` runtime, React integration, messengers, workflows, extensions, or tools, no migration is required.

## Replacement table

| Existing use | Required change |
| --- | --- |
| `@cloudflare/think/vite` | Use `agents/vite` for decorators and `agents:skills`, alongside `@cloudflare/vite-plugin`. |
| `virtual:think/entry` | Add a real Worker entry, such as `src/server.ts`, that explicitly exports each Think class. |
| Generated bindings, migrations, and routing | Declare top-level Durable Object bindings and migrations in `wrangler.jsonc`; route with `routeAgentRequest()` and, for custom sub-agent routing, `routeSubAgentRequest()`. |
| `@cloudflare/think/framework` | Move generated configuration and class exports into application code. |
| `@cloudflare/think/server-entry` | Use Agents SDK routing helpers and application-owned request handlers. |
| `think types` | Use `wrangler types`. |
| `think init` or `create-think` | Use `npx create-cloudflare@latest --template cloudflare/agents-starter`, or manually configure a Think Worker. |
| `think studio`, `think state`, or `think inspect` | No direct replacement. |

The same rows with the cf CLI:

- Bindings and migrations: in `cloudflare.config.ts`, an env binding `bindings.durableObject({ worker: "<this worker>", exportName })` plus a `worker.exports` entry `exports.durableObject({ storage: "sqlite" })` per class. `worker.exports` replaces the `migrations` list (`cf-projects.md`).
- `think types`: `cf workers types` (legacy Wrangler project: `wrangler types`).
- `think init`: `cf init`, then install Think (`cf-projects.md`, "New project").
- An old-framework project with a Wrangler config: `cf migrate --dry-run`, then `cf migrate`, when the user asks. It writes `cloudflare.config.ts` and converts `new_sqlite_classes` to `worker.exports` (verified with cf 1.1.0). Check that every generated class name matches the deployed `ThinkAgent_*` / `ThinkSubAgent_*` names.

The `bb think state` and `bb think trace` commands of this plugin cover part of what `think state` and `think inspect` did, for local `cf dev` runs (`.cloudflare/state/v3`) and legacy `wrangler dev` runs (`.wrangler/state/v3`).

## Warning: keep the generated class names

> Existing deployments must preserve generated `ThinkAgent_*` and `ThinkSubAgent_*` constructor names and existing migration history. Sub-agent registries use `Class.name`, so export aliases alone do not preserve compatibility. If renaming classes, use a data-preserving Durable Object rename migration.

In practice:

- Name your hand-written classes exactly as the framework generated them (for example `export class ThinkAgent_chat extends Think<Env> {}`). `export { Chat as ThinkAgent_chat }` is not enough, because the stored sub-agent registry looks classes up by `Class.name`, and that is still `Chat`.
- cf project: declare every live class in `worker.exports` under its deployed name. Do not copy renames or deletes that were already applied. Lifecycle changes ship with `cf deploy` and cannot be rolled back.
- To rename a class with cf: `ThinkAgent_chat: exports.durableObject({ state: "renamed", renamedTo: "Chat" })` plus a live `Chat: exports.durableObject({ storage: "sqlite" })`, and point the env binding's `exportName` at `Chat`, in the same deploy (UNVERIFIED: the rename state is from the cf docs, not run here). Sub-agents stored under the old `Class.name` must be checked separately, because the registry stores the name as data.
- Legacy Wrangler project: copy the existing `migrations` entries unchanged and only append new ones; deleting or editing a past tag can destroy Durable Object data. A rename there is `renamed_classes: [{ from: "ThinkAgent_chat", to: "Chat" }]` with the binding's `class_name` changed in the same deploy.

## Minimal hand-written entry

```ts
// src/server.ts
import { Think } from "@cloudflare/think";
import { routeAgentRequest } from "agents";

export class ThinkAgent_chat extends Think<Env> {
	getModel() {
		return "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
	}
}

export default {
	async fetch(request: Request, env: Env) {
		return (await routeAgentRequest(request, env)) ?? new Response("Not found", { status: 404 });
	},
} satisfies ExportedHandler<Env>;
```

```ts
// cloudflare.config.ts
import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
	worker: {
		name: "my-agent", // the deployed Worker name
		compatibilityDate: "2026-12-01",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint: "src/server.ts",
		env: {
			ThinkAgent_chat: bindings.durableObject({ worker: "my-agent", exportName: "ThinkAgent_chat" }),
			AI: bindings.ai(),
		},
		exports: {
			ThinkAgent_chat: exports.durableObject({ storage: "sqlite" }),
		},
	},
});
```

The model id and the Worker name are examples. Use the ones your agent already uses. Keep the env binding: `routeAgentRequest` finds agent namespaces in `env` (`cf-projects.md`).

A project that still deploys with an existing Wrangler config keeps its `durable_objects.bindings` and full `migrations` history there unchanged; do not create a new Wrangler config for it.

## Other 0.16.0 breaking changes

- `textDeltaFromStreamChunk()` from `@cloudflare/think/messengers` is replaced by `TextStreamCallback`, which takes the complete structured stream events.
- Think 0.16.0 requires `agents >=0.20.2` (upgrade to `agents@0.21.0`).
- Streamed text segments separated by tool calls are now joined with a space. Update exact-text test expectations.
- Workspace image reads are emitted as `image-data` model content (PDFs stay `file-data`).
- `useAgentChat` observer error frames are terminal. Error bodies are no longer merged into an empty assistant message.

## After migrating to 0.16, continue to 0.25

Releases since then have more breaking changes. The main ones for 0.25.x are in `api-inventory.md` ("Docs vs code"). Note especially: an agent last started before 0.20.0 must start once on a version from 0.20.0 to 0.24.0 before 0.25.x, or its undelivered workflow notifications are lost, and 0.25.0 migrates storage in place with no rollback.
