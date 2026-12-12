---
name: cloudflare-think
description: Version-pinned API reference and workflow for building Cloudflare Project Think agents with @cloudflare/think (the Think harness on the Agents SDK, Durable Objects and AI SDK v7). Use when writing, reviewing, debugging, testing or upgrading code that imports @cloudflare/think, extends the Think class, or touches Think lifecycle hooks, context blocks and memory, sessions, sub-agents and agent tools, scheduled tasks, messengers, actions, recovery, migration from the old Think framework (ThinkAgent_* classes), or inspecting deployed Think agents in a connected Cloudflare account (remote traces, Durable Object namespaces, Agent Memory).
---

# Cloudflare Think

Think (`@cloudflare/think`) is an agent harness from Cloudflare. You subclass `Think`, which extends `Agent` from `agents`. Each instance is a Durable Object with SQLite. Think owns the chat loop (AI SDK v7 `streamText`), the conversation storage, context blocks, tools, recovery and scheduling. You override methods and set class fields.

## Version pin

- Code: `@cloudflare/think` **0.25.2**, with `agents` **0.36.0** and `ai` ^7.
- Docs: the cleaned Cloudflare pages in `references/` still describe **0.24.0**. Where they disagree with 0.25.2, `references/api-inventory.md` is right (checked against the shipped `.d.ts` files). The main traps:
  - `getScheduledTasksScope()` was removed in 0.25.0.
  - `this.context` is now typed `Context`.
  - `TurnConfig.system` is deprecated in favour of `instructions`.
  - `afterToolCall` reads `toolExecutionMs` and `toolOutput`.
  - The default system prompt is not `"You are a helpful assistant."`.
- If the project has a different version installed, run `bb think docs check` first. Different minor versions in 0.x can break code.

## Before writing Think code

Read the relevant reference first. Do not write Think code from memory: the API changes between minor versions. Start with `references/api-inventory.md`, then open the topic page.

| Task | Read |
| --- | --- |
| Any Think code: overrides, fields, defaults, exports, peer deps | `api-inventory.md` |
| New project, Worker entry, wrangler config | `think-getting-started.md`, `think.md` |
| Overrides and class fields | `think-configuration.md` |
| Hooks (`beforeTurn`, `beforeToolCall`, `onChatResponse`, ...) | `think-lifecycle-hooks.md` |
| Tools, MCP, workspace, fetch tools | `think-tools.md`, `think-client-tools.md` |
| Context blocks, memory, external memory, Agent Memory | `memory.md`, `think-context.md`, `concepts-context.md` |
| Conversation storage, compaction, media eviction | `think-sessions.md`, `concepts-sessions.md`, `runtime-capabilities-sessions.md` |
| Sub-agents, agent tools | `think-sub-agents.md`, `agent-class-agent-tools.md` |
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

To get a page in the terminal, run `bb think docs <topic>` (for example `bb think docs lifecycle-hooks` or `bb think docs api-inventory`). `bb think docs` alone lists the topics.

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
- Sub-agents: `subAgent(cls, name)`, `parentAgent(cls)`, `agentTool(cls, opts)` from `agents/agent-tools`, `runAgentTool`, `routeSubAgentRequest`.
- Subpaths: `/react` (`useAgentChat`), `/workflows`, `/messengers`, `/messengers/telegram`, `/tools/fetch`, `/tools/sandbox`, `/tools/extensions`, `/extensions`, and the deprecated `/tools/execute` and `/tools/browser`.

## Rules

- Export every Think class from the Worker entry. Each one needs a Durable Object binding and a `new_sqlite_classes` migration in `wrangler.jsonc`. Never edit past migrations.
- Projects from the old framework must keep the `ThinkAgent_*` / `ThinkSubAgent_*` class names (`migration-0.16.md`).
- Model writes to context blocks do not change the frozen system prompt. Use `whenChanged: "remind"` only for values that must change mid-conversation.
- In tests, script models with `MockLanguageModelV4` from `ai/test` (`testing.md`). Do not call real providers.

## Commands

| Command | Use it when |
| --- | --- |
| `bb think doctor [path]` | After setting up or changing a Think project, or when an agent misbehaves at startup: checks the project's Think setup and reports problems |
| `bb think docs check` | Before relying on these references: compares the installed `@cloudflare/think` with the pinned 0.25.2 |
| `bb think docs [topic]` | To print a reference page |
| `bb think state [path]` | To inspect a local `wrangler dev` agent's stored transcript, context blocks and scheduled tasks |
| `bb think trace [path]` | To see a local turn's timeline (model calls, tools, durations) |
| `bb think trace --remote [--worker <script>] [--agent <Class>[/<instance>]] [--since 1h]` | To see turns of a deployed agent (needs a Cloudflare connection) |
| `bb think deployed [--all] [--objects]` | To find deployed Workers whose Durable Object classes look like Agent/Think classes |
| `bb think memory …` | To read Cloudflare Agent Memory (private beta): namespaces, profiles, memories, recall |
| `bb think connect status` | To see whether a Cloudflare account is connected and what its token can read |

## Connecting a Cloudflare account

Remote commands and the tools `think_remote_trace`, `think_deployed` and `think_memory_recall` need a Cloudflare API token stored on the bb server. Read `references/cloudflare-account.md` (or run `bb think docs cloudflare-account`) for the details:
- the minimum token permissions per command;
- what remote traces cannot show compared with local ones (no `chat_turn`, `persist_*`, storage ops or logs);
- the error codes;
- Cloudflare's official MCP servers and how to sign in to them.

- If a tool says Cloudflare is not connected, tell the user to create a read-only, account-scoped token at https://dash.cloudflare.com/profile/api-tokens and run `printf '%s' "$CF_API_TOKEN" | bb think connect --token-stdin` in their own terminal. **Never ask for the token in chat**, and never pass a token on a command line yourself.
- `bb think connect` with no token prints the permission list. `bb think connect status` shows the account, the token status and which commands the token can serve. It never shows the token.
- The token is shared by everyone using that bb server. Recommend Workers Metadata Read-Only, which covers both `trace --remote` and `deployed`. Add Agent Memory › Write only if memory is needed.
- For OAuth access to Cloudflare's official MCP servers (`https://mcp.cloudflare.com/mcp` and the Agents SDK docs at `https://agents.cloudflare.com/mcp`), run `bb think connect --mcp`. It prints the `bb mcp-gateway add` / `sign-in` / `test` commands, because the plugin cannot add MCP connections itself. Agents can request the same with `bb_mcp_add_connection` and `bb_mcp_sign_in`, which ask the user for approval.
- Everything remote was built from Cloudflare's documented contracts and is UNVERIFIED-LIVE. If a field looks wrong, compare it with `--json` output and the Cloudflare dashboard.

## Refreshing these references

The pages in `references/` (except the hand-written `agent-base.md`, `api-inventory.md`, `memory.md`, `migration-0.16.md`, `testing.md`) are generated by `scripts/refresh-docs.ts` from https://developers.cloudflare.com/agents/llms.txt. `docs-snapshot.json` records the versions and the hash of each page. After a refresh, re-check `api-inventory.md` and `agent-base.md` against the new `.d.ts` files.
