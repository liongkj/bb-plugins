# Think API inventory (@cloudflare/think 0.25.2, agents 0.36.0)

Hand-written from the shipped type declarations (`node_modules/@cloudflare/think/dist/*.d.ts`, `node_modules/agents/dist/*.d.ts`), runtime defaults read from `dist/think.js`, and `package.json`. Where the website docs (which describe 0.24.0) disagree with the code, the code wins, and the row is marked **Docs differ** with the doc's claim. All docs-vs-code differences are also collected in [Docs vs code](#docs-vs-code) at the end.

`Think<Env extends Cloudflare.Env = Cloudflare.Env, State = unknown, Props extends object = object>` extends `Agent<Env, State, Props>` from `agents`. One instance is one Durable Object with SQLite storage.

## Package

### Export subpaths

| Subpath | Main exports |
| --- | --- |
| `@cloudflare/think` | `Think`, `Session` (= `ThinkSession`), `skills` namespace, `action`, `isAction`, `messengerChannel`, `defaultContextOverflowClassifier`, and the types (`TurnContext`, `TurnConfig`, `StepConfig`, `ToolCallContext`, `ToolCallDecision`, `ToolCallResultContext`, `ChatResponseResult`, `ChatErrorClassification`, `ContextOverflowConfig`, `MediaEvictionConfig`, `MessageConcurrency`, `RunTurn*`, `SubmitMessages*`, `ChatRecovery*`, `ThinkScheduledTask*`, `Channel*`, `Action*`, `TurnTrigger`, ...) |
| `@cloudflare/think/react` | `useAgentChat`, `getAgentMessages`, `getToolApproval`, `getToolCallId`, `getToolInput`, `getToolOutput`, `getToolPartState` |
| `@cloudflare/think/workflows` | `ThinkWorkflow`, `ThinkWorkflowStep`, `ThinkPromptOptions`, `ThinkPrompt*Error` |
| `@cloudflare/think/messengers` | Messenger contracts, `DEFAULT_MESSENGER_CONCURRENCY`, `TextStreamCallback`, Chat SDK bridge |
| `@cloudflare/think/messengers/telegram` | `telegramMessenger` (also default), `telegramSecretTokenVerifier`, `splitTelegramMessageText`, ... |
| `@cloudflare/think/tools/fetch` | `createFetchTools` |
| `@cloudflare/think/tools/execute` | `createExecuteTool`, `createExecuteRuntime`. Deprecated since 0.21.0: give the Workspace a codemode backend instead |
| `@cloudflare/think/tools/browser` | `createBrowserTools`, `createQuickActionTools`, `browser*` helpers. Deprecated since agents 0.31.0: use `browserTool` from `agents/browser/ai-sdk` |
| `@cloudflare/think/tools/extensions` | `createExtensionTools` |
| `@cloudflare/think/tools/sandbox` | `createSandboxTools`. A stub: it returns `{}` and registers no tools. **Docs differ:** not in the docs' export table |
| `@cloudflare/think/extensions` | `ExtensionManager`, `HostBridgeLoopback`. `createBridgeProvider`, `ExtensionContextBridge` and `ExtensionWritableBridge` were removed in 0.25.0 |

Related exports from `agents` 0.36.0 that Think code uses: `agents` (`Agent`, `callable`, `routeAgentRequest`, `routeSubAgentRequest`, `getAgentByName`, `getSubAgentByName`, `getCurrentAgent`; sub-agents through `this.dynamicAgents`), `agents/context` (`Context`, `ContextBlocks`, `AgentContextProvider`, `AgentSearchProvider`, types `ContextConfig`, `ContextProvider`, `WritableContextProvider`, `SearchProvider`, `ContextBlock`), `agents/agent-tools` (`agentTool`), `agents/sessions`, `agents/vite`, `agents/schedules`. `agents` also exports `agents/harness/think`.

### Peer dependencies (package.json)

| Package | Range | Optional |
| --- | --- | --- |
| `agents` | `>=0.35.2 <1.0.0` | no |
| `ai` | `^7.0.0` | no |
| `zod` | `^4.0.0` | no |
| `@cloudflare/computer` | `^0.10.0` | no |
| `@ai-sdk/react` | `^4.0.0` | yes (for `/react`) |
| `react` | `^19.0.0` | yes (for `/react`) |
| `@chat-adapter/telegram` | `^4.29.0` | yes (for Telegram) |

Bundled dependencies: `@ai-sdk/anthropic`, `@ai-sdk/openai`, `@cloudflare/codemode` (`^0.5.7`), `chat`, `workers-ai-provider`.

**Changelog differs:** the 0.25.1 changelog says `agents >=0.35.1`; the 0.25.2 package.json requires `>=0.35.2`.

## Properties (class fields)

Set as class fields on your subclass. Defaults are the runtime values in 0.25.2.

| Property | Type | Default | Notes |
| --- | --- | --- | --- |
| `maxSteps` | `number` | `10` | Tool-call rounds per turn |
| `sendReasoning` | `boolean` | `true` | Send reasoning chunks to clients |
| `messengerConcurrency` | `MessengerConcurrency` | `{ strategy: "burst", debounceMs: 600, queueEntryTtlMs: 1_800_000 }` | For all messengers |
| `messageMetadata?` | `MessageMetadataCallback` | `undefined` | AI SDK message metadata. **Docs differ:** not in the config table |
| `contextOverflow?` | `ContextOverflowConfig` (`reactive?`, `maxRetries?`, `proactive?: { maxInputTokens, headroom?, maxCompactions? }`) | `undefined` (off) | Needs a compaction function set in `configureSession()` |
| `storeMessages` | `boolean` | `false` | **Docs differ:** not in the config table |
| `storeTools` | `boolean` | `false` | **Docs differ:** not in the config table |
| `session` | `ThinkSession` | made at start | The conversation. Configure with `configureSession()` |
| `workspace` | `ThinkWorkspace` | default workspace on this DO's storage | |
| `includeMcpTools` | `boolean` | `true` | |
| `waitForMcpConnections` | `boolean \| { timeout: number }` | `false` | `true` means a 10 s timeout |
| `extensionLoader?` | `WorkerLoader` | `undefined` | **Docs differ:** not in the config table |
| `extensionManager?` | `ExtensionManager` | `undefined` | |
| `hookTimeout` | `number` (ms) | `5000` | Extension hook timeout. **Docs differ:** not in the config table |
| `fetchTools` | `false \| CreateFetchToolsOptions` (without `workspace`, `onEvent`) | `false` | |
| `hydrationByteBudget` | `number` | `32 * 1024 * 1024` | Startup transcript window |
| `mediaEviction` | `MediaEvictionConfig \| boolean` | `true` = `{ keepRecentMessages: 8, minPartBytes: 32768, maxRowsPerPass: 64 }` | `externalizeToWorkspace?` is deprecated and ignored: evicted bytes always stay in the Workspace |
| `truncationStep` | `number` | `8` | |
| `messageConcurrency` | `"queue" \| "latest" \| "merge" \| "drop" \| { strategy: "debounce"; debounceMs? }` | `"queue"` | |
| `chatRecovery` | `true \| { maxAttempts?, stableTimeoutMs?, terminalMessage?, noProgressTimeoutMs?, maxRecoveryWork?, maxInterruptedAttempts?, maxOomRetries?, shouldKeepRecovering?, onExhausted? }` | `true` (`maxAttempts` 10) | `stableTimeoutMs` is deprecated and has no effect. `maxOomRetries` is deprecated (agents 0.29.0): use `maxInterruptedAttempts` |
| `chatStreamStallTimeoutMs` | `number` | `0` (off) | |
| `actionLedgerRetention` | `{ settledMs, pendingMs, maxSweepRows }` | `{ settledMs: 30 d, pendingMs: 90 d, maxSweepRows: 500 }` | **Docs differ:** not in the config table |
| `actionPendingApprovalTtlMs` | `number \| false` | 30 days | Pending durable pauses older than this are dropped at start |
| `actionLedgerPendingRetryLeaseMs` | `number \| false` | `300_000` | |
| `codemode?` | `CodemodeRuntimeHandle` | `undefined` | |
| `harness` (readonly) | `ThinkHarness` | | Internal |
| `static submissionRecoveryStaleMs` (protected) | `number` | `900_000` | Since 0.25.1 measured from the turn's last activity |
| `maxConcurrentAgentTools` (from `Agent`) | `number` | | |

## Overridable methods (configuration)

| Method | Returns | Default | Notes |
| --- | --- | --- | --- |
| `getModel()` | `ThinkModel` (id string or `LanguageModel`) | throws | `@cf/...` runs on Workers AI. `"provider/model"` routes through AI Gateway |
| `getAIBinding()` | `Ai` | `this.env.AI` | |
| `getGateway(model)` | `GatewayOptions \| undefined` | `undefined` | Synchronous |
| `resolveModel(model?)` | `LanguageModel` | | Resolves a string model |
| `getSystemPrompt()` | `string` | a five-paragraph coding-assistant prompt ("You are a careful, capable assistant helping the user complete their task. ...") | An override is always used and is rendered above the context blocks. The built-in default is used only when there are no context blocks and no skills. **Docs differ:** the docs say `"You are a helpful assistant."` |
| `getTools()` | `ToolSet` | `{}` | |
| `configureSession(session)` | `ThinkSession \| Promise<ThinkSession>` | identity | Once during `onStart` |
| `configureContext()` | `ContextConfig[] \| Promise<...>` | `[]` | Once during `onStart`. See `memory.md` |
| `configure<T>(config)` / `getConfig<T>()` | `void` / `T \| null` | | Persisted typed config |
| `getSkills()` | `SkillSource[] \| Promise<...>` | `[]` | |
| `getSkillScriptRunner()` | `SkillScriptRunner \| null` | `null` | Experimental `run_skill_script` |
| `getExtensions()` | `ExtensionConfig[]` | `[]` | **Docs differ:** not in the config table |
| `getActions()` | `Record<string, Action> \| Promise<...>` | `{}` | |
| `authorizeTurn(...)`, `authorizeAction(...)` | decision | | **Docs differ:** not in the config table |
| `getMessengers()` | `ThinkMessengers` | `{}` | |
| `configureChannels()` | `ThinkChannels \| Promise<...>` | `{}` | |
| `getScheduledTasks()` | `ThinkScheduledTasks \| Promise<...>` | `{}` | |
| `getDefaultTimezone()` | `string \| undefined \| Promise<...>` | `undefined` | |
| `getScheduledTasksScope()` | | | **Removed in 0.25.0.** Docs (0.24.0) still list it with default `"root"`. A sub-agent now arms its own declared tasks |
| `renderAttachment(attachment)` | | | Reply attachments |
| `replyAttachments(requestId?)` | `ReplyAttachment[]` | | |
| `describePausedExecution(...)` | | first pending call | |
| `bindActiveDeliverySurface(surface)` | `() => void` | | |
| `deliverNotice(...)` | | `"web"` | |
| `getOnStartDegradations()` | `ReadonlyArray<OnStartDegradation>` | | What failed during start (for example scheduled-task reconcile) |
| `protected get context()` | `Context` | | **Changed in 0.25.0** (was `ContextBlocks`) |

Approvals and Code Mode: `pendingApprovals(executionId?)`, `pendingExecutions(executionId?)`, `approveExecution(executionId)`, `rejectExecution(executionId, reason?, { autoContinue? })`.

## Lifecycle hooks

| Hook | When | Returns |
| --- | --- | --- |
| `configureSession(session)` | Once in `onStart` | `ThinkSession` |
| `configureContext()` | Once in `onStart` | `ContextConfig[]` |
| `beforeTurn(ctx: TurnContext)` | Before `streamText` | `TurnConfig \| void` |
| `beforeStep(ctx: PrepareStepContext)` | Before each model step | `StepConfig \| void` |
| `beforeToolCall(ctx: ToolCallContext)` | Before a server tool runs | `ToolCallDecision \| void` (`allow`, `allow` + `input`, `block` + `reason`, `substitute` + `output`) |
| `afterToolCall(ctx: ToolCallResultContext)` | After a tool outcome is known | `void` |
| `onStepEnd(ctx: StepContext)` | After each step | `void` |
| `onStepFinish(ctx)` | | **Deprecated**, use `onStepEnd` |
| `onChunk(ctx: ChunkContext)` | Per stream chunk | `void` |
| `onChatResponse(result: ChatResponseResult)` | After the turn is persisted | `void` |
| `onChatError(error, ctx?: ChatErrorContext)` | On a turn error | error to propagate |
| `classifyChatError(error, ctx?)` | On a turn error | `ChatErrorClassification \| void` |
| `protected onChatRecovery(ctx: ChatRecoveryContext)` | Before resuming an interrupted turn | `ChatRecoveryOptions \| void` (`{ persist?, continue? }`, both default `true`) |
| `protected onSubmissionStatus(...)` | Submission status change | `void` |
| `onAgentToolStart(run)` / `onAgentToolFinish(...)` (from `Agent`) | Agent-tool run starts / ends | `Promise<void>` |

`TurnContext`: `system`, `messages`, `tools`, `model`, `continuation`, `body?`, `requestId?`, `trigger?`, `abortSignal?`, `messenger?`.

`TurnTrigger`: `"ws-chat" | "rpc" | "programmatic" | "submission" | "scheduled" | "agent-tool" | "auto-continuation" | "recovery-continue" | "recovery-retry"`.

`TurnConfig` (code): `model`, `instructions`, `system` (deprecated in favour of `instructions`), `messages`, `tools`, `activeTools`, `toolChoice`, `maxSteps`, `stopWhen`, `sendReasoning`, `messageMetadata`, `chatStreamStallTimeoutMs`, `maxOutputTokens`, `temperature`, `topP`, `topK`, `presencePenalty`, `frequencyPenalty`, `stopSequences`, `seed`, `maxRetries`, `timeout`, `headers`, `providerOptions`, `telemetry`, `experimental_telemetry`, `experimental_transform`, `repairToolCall`, `output`. **Docs differ:** the docs table lists only `model`, `system`, `messages`, `tools`, `activeTools`, `toolChoice`, `maxSteps`, `sendReasoning`, `chatStreamStallTimeoutMs`, `output`, `providerOptions`, `experimental_telemetry`, `experimental_transform`.

`ToolCallResultContext` (code): the typed call (`toolName`, `toolCallId`, `input`) plus `stepNumber`, `messages`, `toolExecutionMs`, `requestId?`, and `toolOutput: { type: "tool-result"; output } | { type: "tool-error"; error }`. `durationMs`, `success`, `output` and `error` still exist but are deprecated. **Docs differ:** the docs list only the deprecated names.

`ChatResponseResult`: `message`, `requestId`, `continuation`, `status: "completed" | "error" | "aborted"`, `error?`, `recovered?`, `attachments?: ReplyAttachment[]`.

## Turn methods

| Method | Signature / result |
| --- | --- |
| `getMessages()` | `Promise<UIMessage[]>` |
| `messages` (getter) | `UIMessage[]` (cached window) |
| `saveMessages(messages \| (current) => messages, { signal? })` | `Promise<{ status: "completed" \| "error" \| "skipped" \| "aborted"; error?; reason? }>`. Runs a turn and waits |
| `addMessages(messages, { parentId?, mode?: "append" \| "upsert", broadcast? })` | Store without running a turn. `broadcast: false` fixed in 0.25.2 |
| `clearMessages()` | `Promise<void>`. Client side: `clearHistory()` from `useAgentChat` |
| `protected continueLastTurn(body?, opts?)` | Continue the last assistant reply |
| `runTurn({ mode: "wait" \| "submit" \| "stream", ... })` | `TurnResult` / `SubmitMessagesResult` / `void` |
| `submitMessages(messages, { submissionId?, idempotencyKey?, metadata?, channel? })` | `SubmitMessagesResult` (durable acceptance) |
| `inspectSubmission(id)`, `listSubmissions(opts?)` | Submission status |
| `waitForSubmission(id, { timeoutMs? })` | |
| `cancelSubmission(id)` | `{ outcome: "not_found" \| "already_terminal" \| "cancelled" }` |
| `deleteSubmission(id)`, `deleteSubmissions(opts?)` | `boolean` / `number` |
| `chat(input, callback: StreamCallback, { signal?, clientTools?, onClientToolCall?, channel?, metadata? })` | Stream over RPC |
| `chatWithMessengerContext(...)`, `getMessengerContext()` | Messenger turns |
| `cancelChat(requestId, reason?)`, `cancelAllChats()` | Public cancellation |
| `protected abortRequest(requestId, reason?)`, `abortAllRequests()`, `resetTurnState()` | Lower-level |
| `protected waitUntilStable({ timeout? })` | `Promise<boolean>` |
| `protected hasPendingInteraction()` | `boolean` |
| `protected repairInterruptedToolPart`, `appendMessageToHistory`, `updateMessageInHistory`, `syncMessagesFromStorage` | History plumbing |
| Getters `activeChannel`, `activeTurnMetadata`, `activeTurn`, `sessions`, `streams` | |

## Session (`ThinkSession`, exported as `Session`)

Current methods: `onCompaction`, `compactAfter`, `onCompactionError`, `history`, `historyBatches`, `getHistory`, `getRecentHistory`, `getHistoryRowStats`, `getMessage`, `getLatestLeaf`, `getBranches`, `search`, `appendMessage`, `updateMessage`, `upsertMessage`, `importMessage`, `deleteMessages`, `clearMessages`, `addCompaction`, `getCompactions`, `compact`.

Deprecated (use `configureContext()` and `this.context`): `withContext`, `withCachedPrompt`, `addContext`, `removeContext`, `getContextBlock`, `getContextBlocks`, `replaceContextBlock`, `appendContextBlock`, `freezeSystemPrompt`, `refreshSystemPrompt`, `tools`.

## Context (`this.context: Context`)

`build`, `prepare`, `prepareTurn`, `project`, `freezeSystemPrompt`, `refreshSystemPrompt`, `reminder`, `load`, `getBlock`, `getBlocks`, `setBlock`, `appendToBlock`, `addBlock`, `removeBlock`, `tools`. Full detail in `memory.md`.

## Sub-agents and agent tools

On `Agent` (agents 0.36.0). Sub-agents are managed through `this.dynamicAgents` (since agents 0.23.0). The `subAgent`, `abortSubAgent`, `deleteSubAgent`, `hasSubAgent` and `listSubAgents` methods still work but are deprecated. The generated pages `think-sub-agents.md` and `think.md` still use `subAgent`.

| Method | Signature |
| --- | --- |
| `this.dynamicAgents.get(cls, name)` | `Promise<DynamicAgentStub<T>>` (a facet stored in the parent). Replaces `subAgent` |
| `this.dynamicAgents.abort(cls, name, reason?)` | `void`. Replaces `abortSubAgent` |
| `this.dynamicAgents.delete(cls, name)` | `Promise<void>`. Replaces `deleteSubAgent` |
| `this.dynamicAgents.has(cls \| className, name)` | `boolean`. Replaces `hasSubAgent` |
| `this.dynamicAgents.list(cls \| className?)` | `Array<{ className; name; createdAt }>`. Replaces `listSubAgents` |
| `parentAgent(cls)` | `Promise<DurableObjectStub<T>>` |
| `runAgentTool(cls, { input, runId?, parentToolCallId?, displayOrder?, signal?, inputPreview?, display?, detached?, eventDelivery?: "full" \| "terminal" })` | `RunAgentToolResult` or, with `detached: true \| { onFinish?, maxBudgetMs?, noProgressBudgetMs?, notify?, onMilestones? }`, `DetachedRunAgentToolResult` |
| `cancelAgentTool(runId, reason?)` | `Promise<void>` |
| `hasAgentToolRun(cls \| agentType, runId)` | `boolean` |
| `clearAgentToolRuns({ olderThan?, status? })` | `Promise<void>` |

`agentTool(cls, { description, inputSchema, outputSchema?, displayName?, icon?, display? })` from `agents/agent-tools` returns an AI SDK `Tool` that runs the child agent as a tool.

Routing helpers: `routeAgentRequest(req, env)`, `routeSubAgentRequest(req, parent, opts?)`, `getAgentByName`, `getSubAgentByName(parent, cls, name)`.

Child-side members on `Think`: `startAgentToolRun`, `cancelAgentToolRun(runId, reason?)`, `inspectAgentToolRun`, `getAgentToolChunks`, `tailAgentToolRun`, `reportProgress<T>(...)`. Override points (protected): `formatAgentToolInput(input): UIMessage`, `getAgentToolOutput(runId)` (default none), `getAgentToolSummary(runId, output)` (default: the reply text), `formatDetachedCompletion`, `formatDetachedMilestone`.

## Docs vs code

The website docs describe 0.24.0. These differences were found against 0.25.2:

1. `getScheduledTasksScope()` is in the docs config table but was removed in 0.25.0.
2. `this.context` is typed `Context` since 0.25.0. Older code annotated it `ContextBlocks`.
3. The default `getSystemPrompt()` text is a long coding-assistant prompt, not `"You are a helpful assistant."`.
4. `TurnConfig.system` is deprecated in favour of `instructions`. Many `streamText` options (`temperature`, `maxOutputTokens`, `stopWhen`, `repairToolCall`, `telemetry`, ...) are accepted but undocumented.
5. `afterToolCall`: the docs fields `durationMs`, `success`, `output`, `error` are deprecated aliases of `toolExecutionMs` and `toolOutput`.
6. `chatRecovery.maxOomRetries` is undocumented and deprecated (use `maxInterruptedAttempts`). `stableTimeoutMs` is still in the docs but has no effect.
7. Undocumented members: `storeMessages`, `storeTools`, `messageMetadata`, `extensionLoader`, `hookTimeout`, `getExtensions`, `authorizeTurn`, `authorizeAction`, `actionLedgerRetention`, `actionPendingApprovalTtlMs`, `actionLedgerPendingRetryLeaseMs`.
8. `@cloudflare/think/tools/sandbox` is exported but not in the docs export table. `createSandboxTools` is a stub that returns no tools.
9. Peer `agents` is `>=0.35.2` in package.json, not `>=0.35.1` as in the 0.25.1 changelog.
10. There is no server `clearHistory()`. Server code uses `clearMessages()`. `clearHistory()` is the client helper from `useAgentChat`.
11. `think-context.md` (0.24) says reminders are not stored. In 0.25.2 a changed `remind` block is sent once after that turn's user message, recorded there, and replayed in the same place on later turns, so only the new suffix misses the prompt cache. See `memory.md`.
12. Sub-agent examples use `subAgent()`, deprecated since agents 0.23.0 in favour of `this.dynamicAgents.get()`. Other deprecated names shown in the generated pages are listed in `deprecations.md`.

Other 0.25.0 breaking changes not visible in the docs: messenger reply exports (`messengerReplySnapshot`, `MESSENGER_REPLY_FIBER_NAME`, `DeliveryTag`) removed. Storage migrates in place at first start, and rolling back afterwards is not supported. An agent last started before 0.20.0 must start once on 0.20.0 to 0.24.0 first. New in 0.25.0: tool `recovery: "rerun"`, `ctx.messenger.author`, and `stepNumber` on the `beforeToolCall` context.

Other 0.25.0 behaviour changes that tests and traces see:

- A continued reply (after a tool approval or a client tool result) is one assistant message. Before 0.25.0 it was two. Message counts in tests and in `bb think state --messages` change.
- A turn cut by a restart keeps its request id and ends once.
- A model response cut with no finish signal is recovered instead of being stored half done.
- Durable pauses older than `actionPendingApprovalTtlMs` (30 days) are dropped at start.
- Fewer setup spans. `prepare_agent` sits beside `chat_turn`, not inside it.

The package also ships Markdown docs in `node_modules/@cloudflare/think/docs/` (including `multi-chat.md`, which is not on the website). It ships no CHANGELOG. The changelog is at https://github.com/cloudflare/agents/blob/main/packages/think/CHANGELOG.md.
