# Migrating off the Think framework (removed in 0.16.0)

Source: `@cloudflare/think` CHANGELOG, 0.16.0 (https://github.com/cloudflare/agents/blob/main/packages/think/CHANGELOG.md). The table and the warning below are quoted from it.

Before 0.16.0, Think shipped a convention-driven framework: a Vite plugin, a generated Worker entry and virtual modules, a `think` CLI, Studio, framework helpers, server-entry helpers, and the `create-think` scaffolder. 0.16.0 removed all of it. Think remains an explicit runtime: you write the Worker entry, export each class, and declare bindings and migrations in `wrangler.jsonc`.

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

The `bb think state` and `bb think trace` commands of this plugin cover part of what `think state` and `think inspect` did, for local `wrangler dev` runs.

## Warning: keep the generated class names

> Existing deployments must preserve generated `ThinkAgent_*` and `ThinkSubAgent_*` constructor names and existing migration history. Sub-agent registries use `Class.name`, so export aliases alone do not preserve compatibility. If renaming classes, use a data-preserving Durable Object rename migration.

In practice:

- Name your hand-written classes exactly as the framework generated them (for example `export class ThinkAgent_chat extends Think<Env> {}`). `export { Chat as ThinkAgent_chat }` is not enough, because the stored sub-agent registry looks classes up by `Class.name`, and that is still `Chat`.
- Copy the existing `migrations` entries into `wrangler.jsonc` unchanged, and only append new ones. Deleting or editing a past migration tag can destroy Durable Object data.
- To rename a class, add a migration with `renamed_classes: [{ from: "ThinkAgent_chat", to: "Chat" }]` and change the binding's `class_name` in the same deploy. Sub-agents stored under the old `Class.name` must be checked separately, because the registry stores the name as data.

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

```jsonc
// wrangler.jsonc (keep the migration history you already deployed)
{
	"main": "src/server.ts",
	"compatibility_flags": ["nodejs_compat"],
	"ai": { "binding": "AI" },
	"durable_objects": { "bindings": [{ "name": "ThinkAgent_chat", "class_name": "ThinkAgent_chat" }] },
	"migrations": [{ "tag": "v1", "new_sqlite_classes": ["ThinkAgent_chat"] }]
}
```

The model id is an example. Use the one your agent already uses.

## Other 0.16.0 breaking changes

- `textDeltaFromStreamChunk()` from `@cloudflare/think/messengers` is replaced by `TextStreamCallback`, which takes the complete structured stream events.
- Think 0.16.0 requires `agents >=0.20.2` (upgrade to `agents@0.21.0`).
- Streamed text segments separated by tool calls are now joined with a space. Update exact-text test expectations.
- Workspace image reads are emitted as `image-data` model content (PDFs stay `file-data`).
- `useAgentChat` observer error frames are terminal. Error bodies are no longer merged into an empty assistant message.

## After migrating to 0.16, continue to 0.25

Releases since then have more breaking changes. The main ones for 0.25.x are in `api-inventory.md` ("Docs vs code"). Note especially: an agent last started before 0.20.0 must start once on a version from 0.20.0 to 0.24.0 before 0.25.x, or its undelivered workflow notifications are lost, and 0.25.0 migrates storage in place with no rollback.
