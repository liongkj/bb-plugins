# Agent base class (agents 0.36.0)

Hand-written. Checked against the shipped `agents` 0.36.0 `.d.ts` files (`Agent` in `dist/agent-routing-*.d.ts`, schedule types in `dist/scheduler-*.d.ts`, `callable` in `dist/callable-decorator-*.d.ts`, `AgentStaticOptions` in `dist/agent-options-*.d.ts`).

`Think<Env, State, Props>` extends `Agent<Env, State, Props>`, so every member below is available in a Think subclass. Think adds the chat loop on top; it does not replace these APIs. For Think's own overrides and fields, see `api-inventory.md`.

## State synced to clients

```ts
type Counter = { count: number };

export class MyAgent extends Think<Env, Counter> {
	initialState: Counter = { count: 0 };

	increment() {
		this.setState({ count: this.state.count + 1 });
	}

	validateStateChange(next: Counter, source: Connection | "server") {
		if (next.count < 0) throw new Error("count must be >= 0");
	}

	onStateChanged(state: Counter | undefined, source: Connection | "server") {}
}
```

| Member | Notes |
| --- | --- |
| `initialState: TState` | Seeds `this.state` the first time it is read. |
| `get state(): TState` | Lazily loaded from the `cf_agents_state` row and cached in memory. |
| `setState(state: TState): void` | Replaces the whole state (it does not merge), persists it, and broadcasts it to connected clients. Throws when called from a readonly connection's context. |
| `validateStateChange(next, source)` | Runs before persisting. It must be synchronous. Throw to reject the update. |
| `onStateChanged(state, source)` | Notification after the state is persisted and broadcast. Errors go to `onError` and do not undo the update. |
| `onStateUpdate(state, source)` | Deprecated alias of `onStateChanged`, to be removed in the next major version. |
| `setConnectionReadonly(conn, readonly?)`, `isConnectionReadonly(conn)`, `shouldConnectionBeReadonly(conn, ctx)` | Stop specific clients from changing state. |

Clients read the state through `useAgent({ onStateUpdate })` (`agents/react`) or `AgentClient` (`agents/client`), and write it with `agent.setState(state)`.

Agent state is separate from Think's conversation storage and context blocks. Use it for UI-visible app state, not for model memory (`memory.md`).

## Scheduling

```ts
await this.schedule(60, "remind", { text: "hi" });            // delay in seconds
await this.schedule(new Date("2027-01-01"), "remind", payload); // at a date
await this.schedule("0 9 * * 1-5", "dailyReport");             // cron, idempotent by default
await this.scheduleEvery(30, "tick");                          // every 30 s, idempotent

async remind(payload: { text: string }, schedule: Schedule<{ text: string }>) {}
```

| Member | Notes |
| --- | --- |
| `schedule(when: Date \| string \| number, callback: keyof this, payload?, options?)` | A number is a delay in seconds, a string is a cron expression, a `Date` is a one-shot time. Returns a `Schedule`. |
| `scheduleEvery(intervalSeconds, callback, payload?, options?)` | Fixed interval. Same callback, interval and payload returns the existing row, so it is safe in `onStart()`. |
| `ScheduleOptions` | `{ retry?: RetryOptions; idempotent?: boolean }`. `idempotent` defaults to `true` for cron and interval, `false` for one-shots. |
| `getScheduleById(id)`, `listSchedules(criteria?)` | Async lookups. `criteria` is `{ id?, type?: "scheduled" \| "delayed" \| "cron" \| "interval", timeRange?: { start?, end? } }`. |
| `getSchedule(id)`, `getSchedules(criteria?)` | Deprecated synchronous forms of the two above. |
| `cancelSchedule(id): Promise<boolean>` | Only matches schedules this agent (or this sub-agent) created. |
| `Schedule<T>` | `{ id, callback, payload, retry?, type, time }` plus `delayInSeconds`, `cron` or `intervalSeconds` depending on `type`. `time` is Unix seconds. |

`schedule()` / `scheduleEvery()` are imperative: each call adds (or dedupes onto) a row at run time. Think's `getScheduledTasks()` is declarative: Think reconciles the declared tasks on startup, keeps one pending occurrence per task, and uses its own DSL (`every 2 hours`, `every weekday at 09:00`) with timezones. Use `getScheduledTasks()` for recurring Think turns and fixed handlers (`think-scheduled-tasks.md`), and `schedule()` for one-off or data-driven timers.

Related: `queue(callback, payload, options?)` runs durable background work in push order, and `this.retry(fn, options?)` retries with backoff. Defaults for both, and for `schedule()`, come from `static options.retry`.

## Connections and messages

| Member | Notes |
| --- | --- |
| `onStart(props?)` | Your initialization; runs on every wake, after the framework's lifecycle components have started. |
| `onConnect(connection, ctx)` | A WebSocket client connected. `ctx.request` is the upgrade request. |
| `onMessage(connection, message)` | A WebSocket message arrived. |
| `onClose(connection, code, reason, wasClean)` | A WebSocket closed. |
| `onRequest(request)` | An HTTP request that no framework component claimed. |
| `onError(connection, error)` / `onError(error)` | Errors from hooks and notification handlers. |
| `getConnectionTags(connection, ctx)` | Tags stored with a hibernating connection; filter with `getConnections(tag)`. |
| `broadcast(msg, without?: string[])` | Send a string or binary frame to every connection, except the connection ids in `without`. |
| `getConnection(id)`, `getConnections(tag?)` | Look up connections. Each has `id`, `state`, `setState`, `send` and `close`. |
| `shouldSendProtocolMessages(connection, ctx)` | Return `false` for clients (for example binary-only devices) that must not receive the identity, state and MCP JSON frames. |

Think runs its chat protocol over the same WebSocket. Think 0.25.2 declares no `onConnect`, `onMessage` or `onClose` of its own, but if you override them in a Think subclass, call `super` so framework handling keeps working, and do not send frames that the `useAgentChat` client could mistake for chat protocol messages.

## Callable methods (RPC from clients)

```ts
import { callable } from "agents";

export class MyAgent extends Think<Env> {
	@callable({ description: "Add two numbers" })
	add(a: number, b: number) {
		return a + b;
	}
}
```

- `callable(metadata?: { description?: string; streaming?: boolean })` is a standard (TC39) method decorator. Only decorated methods can be called by clients.
- Clients call them with `agent.stub.add(1, 2)` or `agent.call("add", [1, 2])` (`useAgent` from `agents/react`, `AgentClient` from `agents/client`).
- `unstable_callable` is the deprecated old name.
- Arguments and return values must be serializable. Treat every argument as untrusted input.
- From other Workers or agents, use Durable Object RPC instead: `const stub = await getAgentByName(env.MyAgent, "name"); await stub.add(1, 2);`.

## Staying alive during long work

| Member | Notes |
| --- | --- |
| `keepAliveWhile(fn)` | Runs `fn` while heartbeats keep the Durable Object from going idle, and stops them when `fn` settles. Prefer this. |
| `keepAlive(): Promise<() => void>` | Starts heartbeats and returns a disposer. Call the disposer in `finally`. |
| `static options = { keepAliveIntervalMs }` | Heartbeat interval, default 30000 ms. An idle Durable Object is evicted after roughly 70-140 s. |

Heartbeats use the alarm, not schedule rows. In a sub-agent (facet) they are delegated to the root parent.

## Static options

`static options: AgentStaticOptions` takes only the keys you want to change:

- `sendIdentityOnConnect`
- `hungScheduleTimeoutSeconds`
- `keepAliveIntervalMs`
- `retry` (defaults for `schedule()`, `queue()` and `this.retry()`)
- `fiberRecoveryHookTimeoutMs`, `fiberRecoveryScanDeadlineMs` and related fiber-recovery limits

## Other base members

- `this.sql\`...\`` runs a query on the agent's SQLite database. It returns rows typed as `T[]`.
- `this.name` is the instance name, and `this.env` holds the Worker bindings.
- `destroy()` deletes the agent's storage and schedules.
- `runFiber(name, fn)` and `onFiberRecovered`: durable fibers (Think uses them for chat recovery; see `think-recovery.md`).
- Sub-agents: `this.dynamicAgents.get/abort/delete/has/list` (agents 0.23.0). The `subAgent`, `abortSubAgent`, `deleteSubAgent`, `hasSubAgent` and `listSubAgents` methods are deprecated aliases (`api-inventory.md`, "Sub-agents and agent tools"; full list in `deprecations.md`).
