# Deprecated APIs (Think 0.25.2, agents 0.36.0, ai 7.1.4, cf 1.1.0)

Hand-written from the `@deprecated` tags in the installed `.d.ts` files of `@cloudflare/think` 0.25.2, `agents` 0.36.0, `ai` 7.1.4 and `@cloudflare/computer` 0.10.0, and from the packages' CHANGELOGs. Paths are relative to `node_modules/`, and the hashed file names are from those versions. "Since" is the release whose CHANGELOG announced the change; "by 0.25.2" means only that the tag is present in that version.

Do not write new code with a name in the left column. Several generated pages in `references/` still show them (noted per row). Where a page and this table disagree, this table wins.

## Think (`@cloudflare/think`)

| Deprecated | Replacement | Since | Source | Still shown in |
| --- | --- | --- | --- | --- |
| `getScheduledTasksScope()` | Removed. A sub-agent arms its own declared tasks | removed in 0.25.0 | Think CHANGELOG 0.25.0 | `think-configuration.md` |
| `TurnConfig.system` | `TurnConfig.instructions` (`TurnContext.system` is still current) | by 0.25.2 | `@cloudflare/think/dist/manager-*.d.ts` (`TurnConfig`) | `think-lifecycle-hooks.md` |
| `TurnConfig.experimental_telemetry` | `TurnConfig.telemetry` | by 0.25.2 | same file | `think-lifecycle-hooks.md` |
| `afterToolCall` ctx `durationMs`, `success`, `output`, `error` | `toolExecutionMs`, `toolOutput.type`, `toolOutput.output`, `toolOutput.error` | by 0.25.2 | same file (`ToolCallResultContext`) | `think-lifecycle-hooks.md` |
| `onStepFinish` | `onStepEnd` | by 0.25.2 | same file | |
| `mediaEviction.externalizeToWorkspace` | Nothing. Ignored; evicted bytes are always kept in the Workspace | Think 0.18.0 | same file (`MediaEvictionConfig`) | |
| Session `withContext`, `withCachedPrompt`, `addContext`, `removeContext`, `getContextBlock(s)`, `replaceContextBlock`, `appendContextBlock`, `freezeSystemPrompt`, `refreshSystemPrompt`, `tools` | `configureContext()` and `this.context.*` (`addBlock`, `removeBlock`, `getBlock(s)`, `setBlock`, `appendToBlock`, ...) | by 0.25.2 | same file (`ThinkSession`) | |
| Session `getPathLength()` | `getHistoryRowStats().length` | by 0.25.2 | same file | |
| `CompactAfterOptions` (`tokenCounter`) | Nothing. Ignored; `compactAfter()` uses the token estimate Sessions stores on each row | by 0.25.2 | same file | |
| Extension manifest `context[].type` | Nothing. Ignored with a warning; the extension writes with `host.setContext()` | by 0.25.2 | same file | |
| `createExecuteTool`, `createExecuteRuntime` (`/tools/execute`) | A Workspace codemode backend with a `codemode:tools` module | Think 0.21.0 | `@cloudflare/think/dist/tools/execute.d.ts` | `think-tools.md` |
| `/tools/browser` (`createBrowserTools`, `createQuickActionTools`, `browser*` helpers) | `browserTool` from `agents/browser/ai-sdk` | agents 0.31.0 | `agents/dist/ai-*.d.ts`; Think's own `.d.ts` has no tag, but it wraps these | `think-tools.md` |
| `createSandboxTools` (`/tools/sandbox`) | Not deprecated but a stub: returns `{}` and registers no tools | 0.25.2 | `@cloudflare/think/dist/tools/sandbox.d.ts` | |

## Agents SDK (`agents`)

| Deprecated | Replacement | Since | Source | Still shown in |
| --- | --- | --- | --- | --- |
| `subAgent(cls, name)` | `this.dynamicAgents.get(cls, name)` | agents 0.23.0 | `agents/dist/agent-routing-*.d.ts` | `think-sub-agents.md`, `think.md`, `agent-class-agent-tools.md` |
| `abortSubAgent`, `deleteSubAgent`, `hasSubAgent`, `listSubAgents` | `this.dynamicAgents.abort` / `delete` / `has` / `list` | agents 0.23.0 | same file | same pages |
| `getSchedules(criteria?)`, `getSchedule(id)` | `listSchedules(criteria?)`, `getScheduleById(id)` (both async) | by 0.36.0 | same file | |
| `chatRecovery.stableTimeoutMs` | Nothing. Has no effect | by 0.36.0 | `agents/dist/chat-host-*.d.ts` (`ChatRecoveryConfig`) | `think-recovery.md` |
| `chatRecovery.maxOomRetries` | `maxInterruptedAttempts` | agents 0.29.0 | same file | |
| Server hook `onStateUpdate` | `onStateChanged` (the client `useAgent({ onStateUpdate })` option is current) | agents 0.4.0 | `agents/dist/agent-routing-*.d.ts` | |
| `unstable_callable` | `callable` | by 0.36.0 | `agents/dist/callable-decorator-*.d.ts` | |
| `unstable_getAITools` | `getAITools` | by 0.36.0 | `agents/dist/agent-routing-*.d.ts` | |
| `MCPClientManager.connect` | `registerServer` + `connectToServer` | by 0.36.0 | same file | |
| Legacy `MCPClientManager.callTool` overload | The v2 request-options overload | by 0.36.0 | same file | |
| Overriding `handleElicitationRequest` | `elicitationHandlers` | by 0.36.0 | same file | |
| `AgentNamespace<T>` | `DurableObjectNamespace<T>` | by 0.36.0 | same file | |
| `SSEEdgeClientTransport`, `StreamableHTTPEdgeClientTransport`, `experimental_createMcpHandler`, an SDK v1 server passed to `createMcpHandler` | The current MCP transports and `createMcpHandler` | by 0.36.0 | `agents/dist/mcp/index.d.ts` | |
| `McpAgent` | Feature-frozen; use `createMcpHandler` for new servers | by 0.36.0 | `agents/dist/mcp/index.d.ts` | |
| `AgentClient.fetch` | `agentFetch` | by 0.36.0 | `agents/dist/client-*.d.ts` | |
| `CdpSession`; a bare-number timeout to `connectBrowserSession` | `CdpConnection`; `{ timeoutMs }` | by 0.36.0 | `agents/dist/session-store-*.d.ts` | |
| Skills `fromManifest` | `manifest` | by 0.36.0 | `agents/dist/skills/index.d.ts` | |
| `AgentsOAuthProvider` | `AgentMcpOAuthProvider` | by 0.36.0 | `agents/dist/do-oauth-client-provider-*.d.ts` | |
| Client tool `inputSchema` (`agents/chat/react`, re-exported by `@cloudflare/think/react`) | `parameters` | by 0.36.0 | `agents/dist/chat/react.d.ts` | |
| `useAgentChat` `experimental_throttle` | `throttle` | by 0.36.0 | same file | |
| `toolsRequiringConfirmation`, `detectToolsRequiringConfirmation` | `needsApproval` on the server tool | by 0.36.0 | same file | |
| `autoSendAfterAllConfirmationsResolved` | `sendAutomaticallyWhen` from the AI SDK | by 0.36.0 | same file | |
| `experimental_automaticToolResolution` | The `onToolCall` callback | by 0.36.0 | same file | |
| `JSONSchemaType` | `JSONSchema7` from `ai` | by 0.36.0 | same file | |
| `unstable_getSchedulePrompt`, `unstable_scheduleSchema` | `getSchedulePrompt`, `scheduleSchema` | by 0.36.0 | `agents/dist/schedule.d.ts` | |
| `createHeaderBasedEmailResolver` | Removed (security: spoofed headers). Use another email resolver | by 0.36.0 | `agents/dist/email-*.d.ts` | |
| `BrowserConnector` and the `browserContent` / `browserScrape` / ... Quick Action helpers | `browserTool` from `agents/browser/ai-sdk` | agents 0.31.0 | `agents/dist/connector-*.d.ts` | |

## AI SDK (`ai` 7)

| Deprecated | Replacement | Since | Source | Still shown in |
| --- | --- | --- | --- | --- |
| `stepCountIs(n)` | `isStepCount(n)` | ai 7.0.0 | `ai/CHANGELOG.md` (rename); the old name is still exported | `agent-class-agent-tools.md` |
| `result.toUIMessageStreamResponse()`, `toUIMessageStream()`, `pipeUIMessageStreamToResponse()`, `toTextStreamResponse()`, `pipeTextStreamToResponse()` | `createUIMessageStreamResponse({ stream: toUIMessageStream({ stream: result.stream }) })` and the other standalone helpers | ai 7.x | `ai/dist/index-*.d.ts` (`StreamTextResult`) | `agent-class-agent-tools.md` |
| `streamText` / `generateText` option `system` | `instructions` | ai 7.x | `ai/dist/index-*.d.ts` (`Prompt`) | `tools-skills.md` |
| `experimental_telemetry` | `telemetry` | ai 7.x | same file | |
| `onStepFinish`, `onFinish` (`streamText`) | `onStepEnd`, `onEnd` | ai 7.x | same file | |
| `result.fullStream`, `totalUsage` | `result.stream`, `usage` | ai 7.x | same file | |
| `generateObject`, `streamObject` | `generateText` / `streamText` with `output` | ai 7.x | same file | |
| `experimental_repairToolCall` | `repairToolCall` | ai 7.x | same file | |
| `addToolResult` | `addToolOutput` | ai 7.x | same file | |
| `textEmbeddingModel` on the agents AI provider | `embedding` or `embeddingModel` | by agents 0.36.0 | `agents/dist/index-*.d.ts` | |
| `getToolOrDynamicToolName` | `getToolName` | ai 7.x | `ai/dist/index-*.d.ts` | |
| `experimental_include`, `includeRawChunks` | `include`, `include.rawChunks` | ai 7.x | same file | |

Removed in AI SDK 7 (do not use at all): `maxSteps` on `streamText` (Think's own `maxSteps` field is current), `CoreMessage`, `convertToCoreMessages`, `toDataStreamResponse`, `createDataStreamResponse`, `StreamData`, `experimental_output`.

## `@cloudflare/computer` 0.10.0

| Deprecated | Replacement | Source |
| --- | --- | --- |
| Tool-set option `shell` | `exec: { backends, output }` | `@cloudflare/computer/dist/shared-*.d.ts` |
| `ExecToolOptions.streamMaxBytes` | Nothing. Ignored | same |
| `LegacyContainerBackend`, `withLegacyWorkspaceContainer` | `ContainerBackend`, `withWorkspaceContainer` from `@cloudflare/computer/backends/container` | `@cloudflare/computer/dist/backends/container-legacy/index.d.ts` |

## Tooling and Cloudflare products

| Legacy | Use instead | Source |
| --- | --- | --- |
| A new `wrangler.jsonc` / `wrangler.toml`, `wrangler dev`, `wrangler deploy`, `wrangler types` in a new project | `cloudflare.config.ts` with `cf dev`, `cf deploy`, `cf workers types` (`cf-projects.md`). Existing Wrangler projects keep Wrangler until the user asks to migrate | developers.cloudflare.com/cf/wrangler |
| Wrangler `migrations` (`new_sqlite_classes`, ...) | `worker.exports` with `exports.durableObject({ storage: "sqlite" })` | developers.cloudflare.com/cf/wrangler/reference |
| `wrangler tail`, `wrangler secret put` | `cf observability tail --worker`, `cf workers secrets update` | same |
| MCP servers `observability.mcp.cloudflare.com`, `bindings.mcp.cloudflare.com` | `https://mcp.cloudflare.com/mcp` | `cloudflare-account.md` |
| `@cloudflare/think/vite`, `virtual:think/entry`, `think` CLI | Removed in Think 0.16.0 (`migration-0.16.md`) | Think CHANGELOG 0.16.0 |
