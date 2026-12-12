# Memory in Think: context blocks, sessions, and external memory

Hand-written. Checked against `agents@0.36.0` `dist/context-*.d.ts` and `@cloudflare/think@0.25.2` `dist/*.d.ts`. Cloudflare's own pages: `think-context.md`, `think-sessions.md`, `concepts-context.md`, `concepts-sessions.md`, `runtime-capabilities-sessions.md`.

Think has two kinds of memory:

| Kind | Where it lives | What the model sees | Pluggable in Think? |
| --- | --- | --- | --- |
| Context blocks | A provider per block (default: SQLite table `cf_agents_context_blocks`) | Rendered sections of the system prompt | Yes, per block, through `configureContext()` |
| Session (the conversation) | SQLite tables `cf_agents_session_messages` and others, owned by `Sessions` from `agents/sessions` | The message history | No. Only the session's behaviour (compaction and so on) can be configured, through `configureSession()` |

## Context blocks

Declare blocks by overriding `configureContext(): ContextConfig[] | Promise<ContextConfig[]>`.

```ts
import { Think } from "@cloudflare/think";
import { AgentSearchProvider, type ContextConfig } from "agents/context";

export class MyAgent extends Think<Env> {
	configureContext(): ContextConfig[] {
		return [
			{ label: "soul", provider: { get: async () => "You are a careful assistant." } },
			{ label: "memory", description: "Facts about the user worth keeping", maxTokens: 1000 },
			{ label: "notes", description: "Searchable notes", provider: new AgentSearchProvider(this) },
			{ label: "today", provider: { get: async () => new Date().toDateString() }, whenChanged: "remind" },
		];
	}
}
```

`ContextConfig` (from `agents/context`):

| Field | Type | Meaning |
| --- | --- | --- |
| `label` | `string` | Key, and the name the model uses in tools |
| `description?` | `string` | Shown to the model in the header and the tool description |
| `maxTokens?` | `number` | Enforced on `set` |
| `provider?` | `ContextProvider \| WritableContextProvider \| SearchProvider` | Storage. If omitted, the host's default (writable SQLite) |
| `whenChanged?` | `"wait" \| "remind"` | Default `"wait"`. See [Prompt freezing](#prompt-freezing-and-reminders) |

### Provider shapes

Providers are duck-typed: Think checks which methods exist, not which class the object is.

| Provider has | Type in `agents/context` | Block | Prompt shows | Tools added to the turn |
| --- | --- | --- | --- | --- |
| `get()` | `ContextProvider` | Read-only | Full text | None |
| `get()`, `set(content)` | `WritableContextProvider` | Writable | Full text and budget | `set_context` |
| `get()`, `search(query)`, optional `set(key, content)` | `SearchProvider` | Searchable | Whatever `get()` returns (a summary, such as a count) | `search_context`, `set_context` |
| none | default (SQLite) | Writable | Full text and budget | `set_context` |

Exact signatures (agents 0.36.0):

```ts
interface ContextProvider {
	get(): Promise<string | null>;
	init?(label: string): void;
}
interface WritableContextProvider extends ContextProvider {
	set(content: string): Promise<void>;
}
interface SearchProvider extends ContextProvider {
	search(query: string): Promise<string | null>;
	set?(key: string, content: string): Promise<void>;
}
```

Built-in providers in `agents/context`:

- `AgentContextProvider(agent, label?)`: writable, stored in the agent's SQLite. This is what a block with no provider uses.
- `AgentSearchProvider(agent)`: searchable, backed by SQLite FTS5. `get()` returns the count of indexed entries, `set(key, content)` indexes or replaces the entry under `key`, and `search(query)` returns the matches as text.

### `this.context`

In 0.25.x `this.context` is a protected getter of type `Context` (from `agents/context`). Before 0.25.0 it was `ContextBlocks`. Methods:

| Method | Use |
| --- | --- |
| `getBlock(label): ContextBlock \| null` | Read one block (`label`, `description`, `content`, `tokens`, `maxTokens`, `writable`, `isSearchable`) |
| `getBlocks(): ContextBlock[]` | Read all blocks |
| `setBlock(label, content): Promise<ContextBlock>` | Replace a writable block's content from code |
| `appendToBlock(label, content): Promise<ContextBlock>` | Append to a writable block |
| `addBlock(config): Promise<ContextBlock>` | Add a block at runtime. It enters the prompt at the next rebuild |
| `removeBlock(label): boolean` | Remove a block. It leaves the prompt at the next rebuild |
| `refreshSystemPrompt(): Promise<string>` | Render every block again and store the new frozen prompt |
| `freezeSystemPrompt(opts?)`, `reminder(opts?)`, `build`, `prepare`, `prepareTurn`, `project`, `load`, `tools` | Lower-level. Think calls these for you |

The `Session` methods `addContext`, `removeContext`, `getContextBlock(s)`, `replaceContextBlock`, `appendContextBlock`, `freezeSystemPrompt`, `refreshSystemPrompt`, `withContext` and `withCachedPrompt` are deprecated. Use `configureContext()` and `this.context` instead.

### Prompt freezing and reminders

- On the first turn, Think renders every block and stores the result as the system prompt. Later requests reuse that exact text, across restarts, so the provider's prompt cache keeps working.
- A model write through `set_context` is saved at once, but the frozen prompt does not change. The tool call in the transcript tells the model what it wrote.
- A code write through `setBlock` or `appendToBlock` reaches the model once, after the next user message.
- A block with `whenChanged: "remind"` whose value differs from the frozen prompt is added to the newest user message of every request until a refresh. This breaks the cache from that message on, so use it only for values that must change mid-conversation (the date, workspace state). Return stable values from `get()` (a date, not a timestamp), because any difference counts as a change.
- Think refreshes after a compaction and after the history is cleared. To refresh at another time, call `this.context.refreshSystemPrompt()`.
- The skills catalog is itself a `"remind"` block.

## Sessions are not pluggable in Think

Think installs `Sessions` (from `agents/sessions`) and owns its storage in the Durable Object's SQLite. `configureSession(session)` lets you configure compaction (`onCompaction`, `compactAfter`, `onCompactionError`) and other behaviour, but you cannot swap the message store for another backend. Think holds one session per agent instance. To use several conversations, use one Durable Object per conversation (or sub-agents).

To keep the transcript somewhere else, either:

- copy it out in a hook (`onChatResponse`, or a scheduled task that reads `this.session` history), keeping Think's SQLite as the source of truth, or
- build your own harness: a plain Durable Object or `Agent` running its own model loop. There you can install `Sessions` yourself, or use your own storage (see `runtime-capabilities-sessions.md`, "Your own loop on a plain Durable Object").

## Third-party memory through a ContextProvider

Any memory service with "read a summary", "search" and "write" operations fits a `SearchProvider`. The model then gets `search_context` and `set_context` for that block.

Template (TypeScript; `MemoryClient` stands for your service's SDK):

```ts
import type { SearchProvider } from "agents/context";

interface MemoryClient {
	summary(): Promise<string>;
	query(text: string): Promise<string[]>;
	write(key: string, text: string): Promise<void>;
}

const MAX_RESULT_CHARS = 4000;

export function memoryProvider(client: MemoryClient): SearchProvider {
	return {
		async get() {
			return client.summary();
		},
		async search(query) {
			const hits = await client.query(query);
			if (hits.length === 0) return null;
			const text = hits.join("\n");
			return text.length > MAX_RESULT_CHARS
				? `${text.slice(0, MAX_RESULT_CHARS)}\n[truncated ${text.length - MAX_RESULT_CHARS} chars]`
				: text;
		},
		async set(key, content) {
			await client.write(key, content);
		},
	};
}
```

Use it in `configureContext()`:

```ts
configureContext() {
	return [{ label: "longterm", description: "Long-term memory about the user", provider: memoryProvider(makeClient(this.env)) }];
}
```

Notes:

- `get()` goes into the frozen system prompt. Keep it short and stable (a count, or a profile summary), or the block will change the cache on every refresh.
- For a block the model should only read and overwrite whole, implement `get` and `set(content)` instead, without `search`.
- `init?(label)` is called with the block's label before use. Implement it if one provider instance serves several blocks.

## Cloudflare Agent Memory (private beta)

Agent Memory is a managed memory service bound to a Worker. It is in private beta, and the API can change. Source: developers.cloudflare.com/agent-memory (Workers API page, captured for this plugin).

Wrangler config (`wrangler.jsonc`):

```jsonc
{
	"agent_memory": [{ "binding": "MEMORY", "namespace": "my-namespace" }]
}
```

`npx wrangler types` generates `MEMORY: AgentMemoryNamespace` in `Env`.

Namespace methods:

- `getProfile(profileName)` (at most 100 chars) → `Promise<AgentMemoryProfile>`. Creates the profile if it is missing. The first call may be slow.
- `deleteProfile(profileName)` → `Promise<void>`.

Profile methods:

| Method | Returns | Notes |
| --- | --- | --- |
| `ingest(messages, { sessionId? })` | `Promise<void>` | `messages`: `{ role: "system" \| "user" \| "assistant"; content: string /* ≤32 KB */; timestamp?: Date }`. At most 500 per call. Idempotent. Extracts memories automatically. Batch it (on idle, on compaction), not after every turn |
| `remember({ content, sessionId? })` | `Promise<AgentMemoryMemory>` | Store one known memory |
| `recall(query, { thinkingLevel?, responseLength?, referenceDate? })` | `Promise<{ count; answer; candidates: { id; summary; sessionId; score }[] }>` | Query ≤1 KB. `thinkingLevel` `"low"` (default) \| `"medium"` \| `"high"`. `responseLength` `"short"` \| `"medium"` (default) \| `"long"`. Returns an empty answer when nothing matches |
| `list({ limit?, cursor?, sessionId?, type? })` | `{ memories; cursor? }` | `limit` default 20, max 500. Entries omit `content` |
| `get(id)`, `delete(id)` | `Promise<AgentMemoryMemory>` | Both throw if the memory is missing |
| `deleteSession(sessionId)` | `Promise<void>` | Idempotent |
| `getSummary({ sessionId? })` | `Promise<{ summary: string }>` | Markdown summary of the profile |

`AgentMemoryMemory` is `{ id; type: "fact" | "event" | "instruction" | "task"; summary; content; sessionId: string | null; createdAt: Date; updatedAt: Date }`. A session ID is at most 64 chars.

Cloudflare's own guide exposes `recall()` as a tool (`search_memory`) and calls `ingest()` from a scheduled job. That works in Think through `getTools()`.

### Adapter sketch: Agent Memory as a Think context block

UNTESTED. Not run against a real Agent Memory namespace; the binding is private beta. It type-checks only against the shapes documented above. Verify before relying on it.

Mapping: `search(query)` → `recall(query)`, `set(key, content)` → `remember({ content })`, `get()` → a short count, so the frozen prompt stays stable.

```ts
import type { SearchProvider } from "agents/context";

const RECALL_QUERY_MAX_BYTES = 1024;

function clampUtf8(text: string, maxBytes: number): string {
	const bytes = new TextEncoder().encode(text);
	if (bytes.length <= maxBytes) return text;
	return new TextDecoder().decode(bytes.slice(0, maxBytes)).replace(/�+$/, "");
}

export function agentMemoryProvider(
	memory: AgentMemoryNamespace,
	profileName: string,
	sessionId: string | null,
): SearchProvider {
	const profile = () => memory.getProfile(profileName);
	return {
		async get() {
			const { memories, cursor } = await (await profile()).list({ limit: 100 });
			return `${memories.length}${cursor ? "+" : ""} stored memories. Use search_context to look them up.`;
		},
		async search(query) {
			const { answer } = await (await profile()).recall(clampUtf8(query, RECALL_QUERY_MAX_BYTES), {
				responseLength: "short",
			});
			return answer || null;
		},
		async set(key, content) {
			await (await profile()).remember({ content: key ? `${key}: ${content}` : content, sessionId });
		},
	};
}
```

```ts
configureContext() {
	return [
		{
			label: "longterm",
			description: "Long-term memory about this user. Search before answering personal questions.",
			provider: agentMemoryProvider(this.env.MEMORY, `user-${this.name}`, this.name),
		},
	];
}
```

Open questions about the sketch:

- `get()` runs while the prompt is built. A `list()` call there adds latency to the first turn and to each refresh. A constant string is cheaper.
- Profile naming: one profile per user (not per conversation) is the usual choice. `this.name` is the Durable Object instance name. Map it to a user ID yourself if conversations are per-thread.
- To extract memories from the conversation automatically, call `ingest()` in addition: from `onChatResponse`, after a compaction, or from a scheduled task. Convert Think's `UIMessage` parts to `{ role, content }` text and keep each content under 32 KB.

## MCP as an alternative

If the memory service has an MCP server, connect it instead of writing a provider. Think inherits MCP client support from `Agent`. With `includeMcpTools = true` (the default), the server's tools join every turn. Set `waitForMcpConnections = true` (or `{ timeout: ms }`) so the tools are ready before inference. See `think-tools.md`, "MCP tools".

Trade-offs:

| | ContextProvider | MCP tools |
| --- | --- | --- |
| In the system prompt | Yes (`get()` output, frozen) | No, only tool descriptions |
| Model tools | `search_context` / `set_context` with the block label | The server's own tool names and schemas |
| Code to write | A small adapter | Connection setup only |
| Works when the service is slow | Blocks prompt build if `get()` is slow | The tool call fails or times out on its own |
