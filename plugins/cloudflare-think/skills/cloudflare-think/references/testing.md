# Testing Think agents

Hand-written. Three tools, from most to least verified:

| Approach | What it tests | Verified for this plugin |
| --- | --- | --- |
| `MockLanguageModelV4` from `ai/test` | Your agent's tools, hooks, context blocks and persistence, with a scripted model, no network | Yes: ran under a local dev server (`wrangler dev`, before the move to cf; `cf dev` runs the same workerd runtime) with `@cloudflare/think` 0.25.2, `agents` 0.36.0, `ai` 7.1.4 |
| Vitest with `@cloudflare/vitest-plugin` | Worker and Durable Object behaviour in the real Workers runtime | Documented by Cloudflare (`getting-started-testing-your-agent.md`). Not run for this plugin |
| Cloudflare fake-model server | Streaming, pauses and dropped connections against a scripted Anthropic Messages API | **Unverified.** No source or docs were available. See below |

## Scripted model with `MockLanguageModelV4`

`getModel()` may return a `LanguageModel` object instead of a model id string. `ai/test` (AI SDK v7) provides `MockLanguageModelV4`, whose `doStream` you script per call. Pattern from a working prototype (`src/server.ts`):

```ts
import { Think } from "@cloudflare/think";
import { routeAgentRequest } from "agents";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";

const usage = {
	inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
	outputTokens: { total: 5, text: 5, reasoning: 0 }
};

function scriptedModel() {
	return new MockLanguageModelV4({
		doStream: async ({ prompt }) => {
			const last = prompt[prompt.length - 1];
			const afterTool = last?.role === "tool";
			const parts = afterTool
				? [
						{ type: "stream-start", warnings: [] },
						{ type: "text-start", id: "t1" },
						{ type: "text-delta", id: "t1", delta: "Noted, you like tea." },
						{ type: "text-end", id: "t1" },
						{ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage }
					]
				: [
						{ type: "stream-start", warnings: [] },
						{
							type: "tool-call",
							toolCallId: `call-${Date.now()}`,
							toolName: "set_context",
							input: JSON.stringify({ label: "memory", content: "User likes tea." })
						},
						{ type: "finish", finishReason: { unified: "tool-calls", raw: "tool_use" }, usage }
					];
			return { stream: convertArrayToReadableStream(parts as never[]) };
		}
	});
}

export class ProtoAgent extends Think<Env> {
	getModel() {
		return scriptedModel() as never;
	}

	configureContext() {
		return [
			{ label: "soul", provider: { get: async () => "You are a test agent." } },
			{ label: "memory", description: "Facts about the user", maxTokens: 500 }
		];
	}

	getScheduledTasks() {
		return {
			hourlyDigest: { schedule: "every 1 hour", prompt: "Summarize." }
		} as never;
	}
}

export default {
	async fetch(request: Request, env: Env) {
		return (await routeAgentRequest(request, env)) ?? new Response("not found", { status: 404 });
	}
} satisfies ExportedHandler<Env>;
```

What the script does: the first model step calls the built-in `set_context` tool on the `memory` block. Think runs the tool, then calls the model again with a `tool` message last, and the model replies with text. One user message therefore exercises a tool call, a context write and a final reply.

Points that matter:

- The V4 stream parts use `finishReason: { unified, raw }` and the nested `usage` shape above. Older AI SDK mocks (`MockLanguageModelV2`/`V3`) used other shapes, so examples written for them need changes.
- Script on the prompt, not on a call counter. Think can call the model again during recovery or continuation, and a counter then gives the wrong step.
- The prototype casts with `as never` on `getModel()` and on the stream parts to keep the example short. Try removing the casts in your project; keep them only where the types really do not line up.
- After the turn, check the result through the agent: `this.context.getBlock("memory")`, `getMessages()`, or the SQLite tables (`cf_agents_context_blocks`, `cf_agents_session_messages`). `bb think state [path]` reads these from a local `cf dev` run (`.cloudflare/state/v3`) or a legacy `wrangler dev` run (`.wrangler/state/v3`).
- Since Think 0.25.0 a continued reply (after a tool approval or a client tool result) is stored as one assistant message, not two. Tests that count messages, or index into `getMessages()`, written against 0.24 need new numbers. A turn cut by a restart also keeps its request id, so assert on one `chat_turn` per request id.
- An invalid scheduled-task schedule does not fail startup. Think logs `scheduled-task-reconcile failed; continuing with degraded state`. Check `getOnStartDegradations()` in tests, or run `bb think doctor`.

## Vitest in the Workers runtime

From Cloudflare's testing page (full text in `getting-started-testing-your-agent.md`):

```sh
npm install vitest@^4.1.0 @cloudflare/vitest-plugin --save-dev
```

- Use `@cloudflare/vitest-plugin` 1.9.1 or later. Older local runtimes fail rows larger than about 2.2 MB with `SQLITE_TOOBIG`, and Agents write rows up to 8 MB.
- `vitest.config.js`: `plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })]`, with `cloudflareTest` from `@cloudflare/vitest-plugin` and `defineConfig` from `vitest/config`. This is the Wrangler-config form from Cloudflare's page. UNVERIFIED: whether the plugin reads a `cloudflare.config.ts` project. In a cf project, check the plugin's README for cf support before adding a Wrangler config; do not create one just for tests.
- In tests, `env` and `exports` come from `cloudflare:workers`, and `createExecutionContext` / `waitOnExecutionContext` from `cloudflare:test`. `routeAgentRequest` serves agents at `/agents/:agent/:name`.

Combine both: point `getModel()` at a `MockLanguageModelV4` (for example when an env var such as `TEST_MODEL` is set) so Vitest runs real turns without a model provider. Sketch, not run:

```ts
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { it, expect } from "vitest";

it("stores a memory", async () => {
	const agent = await getAgentByName(env.ProtoAgent, "test-1");
	const result = await agent.saveMessages([
		{ id: "u1", role: "user", parts: [{ type: "text", text: "I like tea." }] }
	]);
	expect(result.status).toBe("completed");
});
```

`saveMessages` runs a turn and waits for it. Its result is `{ status: "completed" | "error" | "skipped" | "aborted", ... }`.

## Cloudflare fake-model server (unverified)

Unverified: no source code, package or documentation for this tool was available when this reference was written. Everything below comes from a second-hand description. Check the real tool before relying on any detail.

As described: a fake-model server that implements the Anthropic Messages API with scripted responses, for testing harness behaviour that a mock in the same process cannot reach (network streaming, slow streams, dropped connections, recovery).

- It is organised in rooms. You create a room with `POST /rooms`, with a body that carries the `script` (the responses to return), `pauses` (where the stream stops for a while), and `continuation` (what to send when the harness continues an interrupted reply).
- The room's base URL is then used as the model's base URL, for example through `createAnthropic({ baseURL })` from `@ai-sdk/anthropic` (bundled with Think) in `getModel()`.
- Drops let you test `chatRecovery` and `chatStreamStallTimeoutMs`: the stream is cut, and the test checks that Think continues the reply once (`recovered: true` in `onChatResponse`).

Unknown: the package name, the exact request and response schema of `POST /rooms`, how the room id appears in the URL, and how authentication is handled.
