---
name: cloudflare-think
description: Version-pinned reference for building, testing, debugging and upgrading Cloudflare Think agents (@cloudflare/think) with the cf CLI, and for inspecting deployed Think agents. Takes precedence over the agents-sdk skill for Think code.
---

# Cloudflare Think

Think (`@cloudflare/think`) is an agent harness from Cloudflare. You subclass `Think`, which extends `Agent` from `agents`. Each instance is a Durable Object with SQLite. Think owns the chat loop (AI SDK v7 `streamText`), the conversation storage, context blocks, tools, recovery and scheduling. You override methods and set class fields.

## Other installed skills

- For any code that imports `@cloudflare/think` or extends `Think`, this skill overrides the agents-sdk skill's `references/think.md` and its chat-agent install line. That page is stale. Use agents-sdk only for base-Agent topics this skill does not cover (MCP servers, email, voice).
- For `cf` commands this skill does not list, load the cf-cli skill. For raw local binding data, load workers-development (Local Explorer).

## Version pin

- Code: `@cloudflare/think` **0.25.2**, with `agents` **0.36.0**, `ai` ^7 and the `cf` CLI **1.1.0**.
- Docs: the generated Cloudflare pages in `references/` still describe Think **0.24.0** and use Wrangler. Where they disagree with 0.25.2, `references/api-inventory.md` is right (checked against the shipped `.d.ts` files). The main traps:
  - `getScheduledTasksScope()` was removed in 0.25.0.
  - `this.context` is now typed `Context`.
  - `TurnConfig.system` and `experimental_telemetry` are deprecated: use `instructions` and `telemetry`.
  - `afterToolCall` reads `toolExecutionMs` and `toolOutput`, not `durationMs`, `success`, `output` or `error`.
  - Use `this.dynamicAgents.get(Cls, name)` and its siblings, not `subAgent()` / `abortSubAgent()` / `deleteSubAgent()` / `hasSubAgent()` / `listSubAgents()`.
  - The default system prompt is not `"You are a helpful assistant."`.
  - Since 0.25.0 a reply continued after a client tool result, an approval or a durable pause is stored as one assistant message, not two.
  - Install Think with its required peers: `npm install @cloudflare/think @cloudflare/computer agents ai zod`. Add `@chat-adapter/telegram` for Telegram. `think-messengers.md` leaves out `@cloudflare/computer` and `zod`.
- `references/deprecations.md` lists every deprecated API found in the installed packages, with its replacement. Never write code that uses a name from that list.
- If the project has a different version installed, run `bb think docs check` first. Different minor versions in 0.x can break code.

## Before writing Think code

Read the relevant reference first. Do not write Think code from memory: the API changes between minor versions. Start with `references/api-inventory.md`, then open the topic page.

| Task | Read |
| --- | --- |
| Any Think code: overrides, fields, defaults, exports, peer deps | `api-inventory.md`, `deprecations.md` |
| New project, Worker config, `cf` commands, secrets, deploy | `cf-projects.md` first, then `think-getting-started.md` and `think.md` for the code |
| Overrides and class fields | `think-configuration.md` |
| Hooks (`beforeTurn`, `beforeToolCall`, `onChatResponse`, ...) | `think-lifecycle-hooks.md` |
| Tools, MCP, workspace, fetch tools | `think-tools.md`, `think-client-tools.md` |
| Context blocks, memory, external memory, Agent Memory | `memory.md`, `think-context.md`, `concepts-context.md` |
| Conversation storage, compaction, media eviction | `think-sessions.md`, `concepts-sessions.md`, `runtime-capabilities-sessions.md` |
| Sub-agents, agent tools | `think-sub-agents.md`, `agent-class-agent-tools.md` (both still show the deprecated `subAgent()`) |
| Agent base class: `setState`/`initialState`, `schedule`/`scheduleEvery`, `onConnect`/`onMessage`/`onRequest`, `@callable`, `broadcast`, `keepAlive` | `agent-base.md` |
| `saveMessages`, `submitMessages`, `runTurn`, `chat` | `think-programmatic-submissions.md`, `think.md` |
| Scheduled tasks | `think-scheduled-tasks.md` |
| Durable recovery, stalls, interruptions | `think-recovery.md` |
| Actions and approvals | `think-actions.md` |
| Messengers (Telegram, Chat SDK) and channels | `think-messengers.md`, `think-channels.md` |
| Workflows (`ThinkWorkflow`) | `think-workflows.md` |
| Skills (`getSkills`) | `tools-skills.md` |
| Tests, mock models | `testing.md`, `getting-started-testing-your-agent.md` |
| Upgrading from the pre-0.16 framework (`think init`, `virtual:think/entry`) | `migration-0.16.md` |
| Cloudflare account, remote traces, deployed agents, Agent Memory API | `cloudflare-account.md` |

To get a page in the terminal, run `bb think docs <topic>` (for example `bb think docs lifecycle-hooks` or `bb think docs cf-projects`). `bb think docs` alone lists the topics.

## API map

```ts
import { Think } from "@cloudflare/think";
import { routeAgentRequest } from "agents";

export class MyAgent extends Think<Env> {
	maxSteps = 10;                       // fields: sendReasoning, messageConcurrency, chatRecovery, fetchTools, ...
	getModel() { return "@cf/..."; }     // or a LanguageModel; "provider/model" goes through AI Gateway
	getSystemPrompt() { return "..."; }
	getTools() { return {}; }            // AI SDK ToolSet
	configureContext() { return []; }    // context blocks (memory.md)
	configureSession(s) { return s; }    // compaction
	getScheduledTasks() { return {}; }
	beforeTurn(ctx) {}                   // -> TurnConfig | void
	beforeToolCall(ctx) {}               // -> allow | block | substitute
	afterToolCall(ctx) {}
	onChatResponse(result) {}
}

export default {
	fetch: async (req: Request, env: Env) =>
		(await routeAgentRequest(req, env)) ?? new Response("Not found", { status: 404 }),
};
```

- Configuration: `getModel`, `getAIBinding`, `getGateway`, `getSystemPrompt`, `getTools`, `getSkills`, `getActions`, `getMessengers`, `configureChannels`, `getScheduledTasks`, `getDefaultTimezone`, `getExtensions`, `configure` / `getConfig`.
- Hooks: `beforeTurn`, `beforeStep`, `beforeToolCall`, `afterToolCall`, `onStepEnd`, `onChunk`, `onChatResponse`, `onChatError`, `classifyChatError`, `onChatRecovery`.
- Turns:
  - `saveMessages` (run a turn and wait)
  - `submitMessages` (durable acceptance)
  - `runTurn({ mode })`
  - `chat` (RPC stream)
  - `addMessages` (store only)
  - `cancelChat` / `cancelAllChats`
  - `clearMessages`
- Memory:
  - `configureContext()` blocks, with providers that have `get`, `get` + `set`, or `get` + `search`
  - model tools `set_context` and `search_context`
  - `this.context.setBlock` / `appendToBlock` / `refreshSystemPrompt`
  - The session store is not pluggable.
- Sub-agents: `this.dynamicAgents.get(cls, name)` (also `abort`, `delete`, `has`, `list`), `parentAgent(cls)`, `agentTool(cls, opts)` from `agents/agent-tools`, `runAgentTool`, `routeSubAgentRequest`, `getSubAgentByName`.
- Subpaths: `/react` (`useAgentChat`), `/workflows`, `/messengers`, `/messengers/telegram`, `/tools/fetch`, `/tools/extensions`, `/extensions`. `/tools/sandbox` is a stub in 0.25.2: `createSandboxTools` returns `{}` and registers no tools. `/tools/execute` and `/tools/browser` are deprecated.

## Rules

- Every new project uses the `cf` CLI and `cloudflare.config.ts` (`cf-projects.md`). Never create `wrangler.jsonc`, `wrangler.json` or `wrangler.toml`, and never hand-write `wrangler.config.ts`.
- The generated pages show Wrangler config and commands. In a `cf` project, translate them with the table in `cf-projects.md` (`wrangler dev` becomes `cf dev`, `durable_objects` becomes `bindings.durableObject`, and so on).
- A project with a Wrangler config and no `cloudflare.config.ts` is a legacy Wrangler project. Keep using Wrangler for dev, build and deploy there (Cloudflare's own rule). Offer `cf migrate --dry-run`, then `cf migrate`, only when the user asks to migrate.
- Export every Think class from the Worker entry, and give each one a Durable Object binding:
  - `cf`: declare the class in `worker.exports` with `exports.durableObject({ storage: "sqlite" })`, and bind it in `worker.env` with `bindings.durableObject({ worker: "<this worker's name>", exportName: "<Class>" })`. Keep the env binding even though `cf migrate` suggests `ctx.exports`: `routeAgentRequest` finds agents by scanning `env`.
  - Legacy Wrangler: a `durable_objects` binding and a `new_sqlite_classes` migration. Never edit past migrations. When migrating to `cf`, declare every live class in `worker.exports` and do not copy the migration history.
- Projects from the old framework must keep the `ThinkAgent_*` / `ThinkSubAgent_*` class names (`migration-0.16.md`).
- Model writes to context blocks do not change the frozen system prompt. Use `whenChanged: "remind"` only for values that must change mid-conversation.
- In tests, script models with `MockLanguageModelV4` from `ai/test` (`testing.md`). Do not call real providers.

## Plugin commands and tools

All `bb think` commands accept `--json`. The project commands (`doctor`, `state`, `trace` without `--remote`) also accept `--host <hostId>` to read a project on another machine, and `state` and `trace` accept `--persist-to <dir>` when the dev server was started with one.

| Command | Agent tool | Use it when |
| --- | --- | --- |
| `bb think doctor [path]` | `think_doctor` | After setting up or changing a Think project, or when an agent misbehaves at startup. Checks packages, peers, the Worker config (`cloudflare.config.ts`, or a legacy Wrangler config), class exports, removed and deprecated imports, and declared schedules |
| `bb think state [path] [--agent <name>] [--limit] [--messages]` | `think_state` | To list local dev agents, or read one agent's stored transcript, context blocks, scheduled jobs, compactions and task runs |
| `bb think trace [path] [--instance <name>] [--limit]` | `think_trace` | To see a local turn's timeline: model calls, tools, durations, persist steps |
| `bb think trace --remote [--worker <script>] [--agent <Class>[/<instance>]] [--since 1h]` | `think_remote_trace` | To see turns of a deployed agent (needs a Cloudflare connection) |
| `bb think deployed [--worker] [--all] [--objects]` | `think_deployed` | To find deployed Workers whose Durable Object classes look like Agent or Think classes |
| `bb think memory [profiles\|list\|get\|recall\|summary] …` | `think_memory_recall` (recall only) | To read Cloudflare Agent Memory (private beta) |
| `bb think login [--memory]`, `login --code-stdin`, `logout` | | The user signs in to Cloudflare (prints a link; the user pastes back the address the browser lands on), or revokes the login |
| `bb think connect status` | | Which credential is in use, the account, granted scopes, expiry and what each command can read |
| `bb think connect --token-stdin [--account <id>]`, `connect --mcp`, `disconnect` | | For CI: store or remove an API token instead of a login, or print how to add Cloudflare's OAuth MCP servers to bb |
| `bb think docs [topic]`, `bb think docs check` | | To print a reference page, or compare the installed `@cloudflare/think` with the pinned 0.25.2 |

- Local state comes from the dev server's state directory: `.cloudflare/state/v3` for `cf dev`, `.wrangler/state/v3` for a legacy `wrangler dev`, or `<dir>/v3` with `--persist-to <dir>`. Run the dev server and send the agent a message first.
- `bb think state` / `trace` give Think-aware views: context blocks, the `chat_turn` timeline, model and tool calls, scheduled tasks. Local Explorer, at `<dev server URL>/cdn-cgi/local/explorer`, shows raw Durable Object SQLite rows, other bindings, logs and traces, and can trigger cron. Both read the same local run.
- Limits: the project tools read only directories inside the thread environment (its additional paths, or the current directory outside a thread), and refuse without an environment. Human output stops at 60,000 characters, and one agent snapshot or trace read stays within 4 MiB. The host machine needs Node 22.13 or later for `node:sqlite`.
- Settings: `oauthGrant` (secret, the login), `apiToken` (secret, the CI token), `preferredAuth` (`login` by default, used when both are stored), `accountId`, `accountName`. `docsMcp` (default on) adds Cloudflare's two sign-in-free docs MCP servers (agents.cloudflare.com/mcp, docs.mcp.cloudflare.com/mcp) to Claude Code, Codex and HTTP-MCP ACP agent sessions, from the next session start.
- The remote tools are always offered, and refuse with `not_connected` until the user connects. Then tell the user to run `bb think login` in their own terminal, approve the link, and paste the address their browser lands on with `bb think login --code-stdin` (add `--memory` for Agent Memory). For CI, a read-only API token works instead: `printf '%s' "$CF_API_TOKEN" | bb think connect --token-stdin`. **Never ask for the code, the redirect address or a token in chat**, never run `bb think login --code` yourself with a value from chat, and never approve a sign-in for the user. If a tool says the login expired or was rejected, the user runs `bb think login` again; if it names a missing scope, the user logs in again with that scope. Everything else (permissions per command, what remote traces lack, error codes, Cloudflare's MCP servers) is in `cloudflare-account.md`.

## Settings page

The user can also connect from Settings → Plugins → Cloudflare Think, section **Cloudflare**: **Add account → Sign in with Cloudflare** (optional Agent Memory checkbox, the link opens in the browser, the user pastes the address the browser lands on into the dialog; that `127.0.0.1` page never loads, also on a remote bb) or **Add account → Use an API token**. Each stored method is a row with its status (Active, Expires in…, Needs sign-in again, Missing permission …, Unchecked), scopes and last check, and a menu: Use for remote commands, Check now, Sign in again, Remove. When a remote tool says `not_connected`, an expired login or a missing scope, point the user to this page or to `bb think login`; the same rules apply: never ask for the address, code or token in chat. The page uses the plugin's RPC (`connection.*`, `login.*`, `token.*`), which refuses other plugins and never returns a secret. `bb plugin rpc call` can reach it like the app; agents must not use it to start, finish or remove a sign-in or a token for the user.

## Refreshing these references

`scripts/refresh-docs.ts` generates the pages in `references/` from https://developers.cloudflare.com/agents/llms.txt, except the hand-written `agent-base.md`, `api-inventory.md`, `cf-projects.md`, `cloudflare-account.md`, `deprecations.md`, `memory.md`, `migration-0.16.md` and `testing.md`. `docs-snapshot.json` records the versions and the hash of each page. Generated pages are not patched, so corrections live in `api-inventory.md`, `deprecations.md` and the Version pin list above. After a refresh, re-check `api-inventory.md`, `agent-base.md`, `memory.md` and `deprecations.md` against the new `.d.ts` files.
