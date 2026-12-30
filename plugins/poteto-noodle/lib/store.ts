// Orders, their stages and the threads that ran them. Every state change is one
// synchronous SQLite transaction, so a reload never leaves an order half moved.
import { randomUUID } from "node:crypto";
import type { StorageApi } from "@get-bb/plugin";
import { REVIEW, type Repo, type TaskType } from "./repos.ts";

export type Database = ReturnType<StorageApi["sqlite"]>;

/** Append only: a shipped statement never changes. */
export const MIGRATIONS = [
  `CREATE TABLE runs (
     id TEXT PRIMARY KEY, thread_id TEXT UNIQUE, status TEXT NOT NULL,
     repos TEXT NOT NULL, task_types TEXT NOT NULL, note TEXT, created_at INTEGER NOT NULL)`,
  `CREATE TABLE orders (
     id TEXT PRIMARY KEY, run_id TEXT NOT NULL, ref TEXT, title TEXT NOT NULL, rationale TEXT NOT NULL,
     project_id TEXT NOT NULL, host_id TEXT NOT NULL, status TEXT NOT NULL, stage_index INTEGER NOT NULL DEFAULT 0,
     failures INTEGER NOT NULL DEFAULT 0, environment_id TEXT, pr TEXT, note TEXT,
     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE stages (
     order_id TEXT NOT NULL, idx INTEGER NOT NULL, do TEXT NOT NULL, prompt TEXT NOT NULL,
     PRIMARY KEY (order_id, idx))`,
  `CREATE TABLE attempts (
     id TEXT PRIMARY KEY, order_id TEXT NOT NULL, stage_index INTEGER NOT NULL, kind TEXT NOT NULL,
     thread_id TEXT UNIQUE, status TEXT NOT NULL, nudges INTEGER NOT NULL DEFAULT 0, report TEXT,
     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE flags (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `ALTER TABLE orders ADD COLUMN synced_status TEXT`,
  `ALTER TABLE runs ADD COLUMN task_ref TEXT`,
  `ALTER TABLE runs ADD COLUMN parent_thread_id TEXT`,
];

/** waiting: needs approval. active: has a stage to run. done: reviewed. stopped: needs a person. */
export type OrderStatus = "waiting" | "active" | "done" | "stopped";
/** stalled: its thread failed or cannot run now, but may still come back. lost: it never will. */
export type AttemptStatus = "running" | "stalled" | "pass" | "fail" | "lost";
export type AttemptKind = "stage" | "diagnose";

export interface Run {
  id: string;
  thread_id: string | null;
  status: "open" | "submitted" | "failed";
  repos: Required<Repo>[];
  taskTypes: TaskType[];
  note: string | null;
  task_ref: string | null;
  parent_thread_id: string | null;
  created_at: number;
}
export interface Order {
  id: string;
  run_id: string;
  ref: string | null;
  title: string;
  rationale: string;
  project_id: string;
  host_id: string;
  status: OrderStatus;
  stage_index: number;
  failures: number;
  environment_id: string | null;
  pr: string | null;
  note: string | null;
  created_at: number;
  updated_at: number;
}
export interface Stage {
  order_id: string;
  idx: number;
  do: string;
  prompt: string;
}
export interface Attempt {
  id: string;
  order_id: string;
  stage_index: number;
  kind: AttemptKind;
  thread_id: string | null;
  status: AttemptStatus;
  nudges: number;
  report: string | null;
  created_at: number;
  updated_at: number;
}
export interface OrderInput {
  ref?: string | undefined;
  title: string;
  rationale: string;
  projectId: string;
  stages: { do: string; prompt: string }[];
}

/** After this many failed stages the order gets one diagnosis, then stops. */
export const MAX_FAILURES = 2;

const LIVE = "('running','stalled')";
const shortId = () => randomUUID().slice(0, 8);

export class Store {
  readonly #db: Database;
  readonly #now: () => number;

  constructor(db: Database, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  #all<T>(sql: string, ...args: unknown[]): T[] {
    return this.#db.prepare(sql).all(...args) as T[];
  }
  #get<T>(sql: string, ...args: unknown[]): T | undefined {
    return this.#db.prepare(sql).get(...args) as T | undefined;
  }
  #run(sql: string, ...args: unknown[]): void {
    this.#db.prepare(sql).run(...args);
  }

  // Runs

  createRun(repos: Required<Repo>[], taskTypes: TaskType[], taskRef: string | null = null): string {
    const id = shortId();
    this.#run(
      "INSERT INTO runs (id, status, repos, task_types, task_ref, created_at) VALUES (?, 'open', ?, ?, ?, ?)",
      id,
      JSON.stringify(repos),
      JSON.stringify(taskTypes),
      taskRef,
      this.#now(),
    );
    return id;
  }
  setRunThread(id: string, threadId: string): void {
    this.#run("UPDATE runs SET thread_id = ? WHERE id = ?", threadId, id);
  }
  closeRun(id: string, status: "submitted" | "failed", note: string | null): void {
    this.#run("UPDATE runs SET status = ?, note = ? WHERE id = ? AND status = 'open'", status, note, id);
  }
  #toRun(row: (Omit<Run, "repos" | "taskTypes"> & { repos: string; task_types: string }) | undefined): Run | null {
    if (row === undefined) return null;
    const { task_types, repos, ...rest } = row;
    return {
      ...rest,
      task_ref: rest.task_ref ?? null,
      parent_thread_id: rest.parent_thread_id ?? null,
      repos: JSON.parse(repos) as Run["repos"],
      taskTypes: JSON.parse(task_types) as TaskType[],
    };
  }
  run(id: string): Run | null {
    return this.#toRun(this.#get("SELECT * FROM runs WHERE id = ?", id));
  }
  runByThread(threadId: string): Run | null {
    return this.#toRun(this.#get("SELECT * FROM runs WHERE thread_id = ?", threadId));
  }
  openRun(): Run | null {
    return this.#toRun(this.#get("SELECT * FROM runs WHERE status = 'open' ORDER BY created_at DESC LIMIT 1"));
  }
  lastRun(): Run | null {
    return this.#toRun(this.#get("SELECT * FROM runs ORDER BY created_at DESC, rowid DESC LIMIT 1"));
  }

  // Orders

  /** Adds every order or none. Throws with a message the scheduler can act on. */
  submit(run: Run, inputs: OrderInput[], status: "waiting" | "active"): Order[] {
    return this.#db.transaction(() => {
      if (this.runByThread(run.thread_id ?? "")?.status !== "open") throw new Error("This run already submitted its orders.");
      const seen = new Set<string>();
      const ids = inputs.map((input) => {
        const repo = run.repos.find((r) => r.projectId === input.projectId);
        if (!repo) {
          throw new Error(`"${input.title}": ${input.projectId} is not an allowed repo. Allowed: ${run.repos.map((r) => r.projectId).join(", ")}.`);
        }
        const allowed = run.taskTypes.filter((t) => t.projectId === null || t.projectId === input.projectId);
        for (const stage of input.stages) {
          if (!allowed.some((t) => t.name === stage.do)) {
            throw new Error(`"${input.title}": unknown stage "${stage.do}". Known here: ${allowed.map((t) => t.name).join(", ")}.`);
          }
        }
        if (input.stages.length < 2 || input.stages.at(-1)?.do !== REVIEW || input.stages[0]?.do === REVIEW) {
          throw new Error(`"${input.title}": start with a work stage and end with "${REVIEW}".`);
        }
        const effectiveRef = input.ref ?? (inputs.length === 1 ? run.task_ref ?? undefined : undefined);
        if (effectiveRef !== undefined) {
          const clash = this.#get<Order>("SELECT * FROM orders WHERE ref = ? AND status != 'done'", effectiveRef);
          if (clash || seen.has(effectiveRef)) {
            throw new Error(`"${input.title}": ${effectiveRef} already has an order${clash ? ` (${clash.id}, ${clash.status})` : " in this list"}.`);
          }
          seen.add(effectiveRef);
        }
        const id = shortId();
        const now = this.#now();
        this.#run(
          `INSERT INTO orders (id, run_id, ref, title, rationale, project_id, host_id, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          run.id,
          effectiveRef ?? null,
          input.title,
          input.rationale,
          input.projectId,
          repo.hostId,
          status,
          now,
          now,
        );
        input.stages.forEach((stage, idx) =>
          this.#run("INSERT INTO stages (order_id, idx, do, prompt) VALUES (?, ?, ?, ?)", id, idx, stage.do, stage.prompt),
        );
        return id;
      });
      this.closeRun(run.id, "submitted", null);
      return ids.map((id) => this.order(id)!);
    })();
  }

  /**
   * Creates a submitted run directly from an interactive chat/CLI caller (no
   * separate scheduler thread) and inserts all validated orders atomically.
   */
  submitDirect(
    repos: Required<Repo>[],
    taskTypes: TaskType[],
    inputs: OrderInput[],
    status: "waiting" | "active",
    parentThreadId: string | null = null,
  ): { runId: string; orders: Order[] } {
    return this.#db.transaction(() => {
      if (inputs.length === 0) throw new Error("At least one order is required.");
      const seen = new Set<string>();
      const runId = shortId();
      const now = this.#now();
      const firstRef = inputs.length === 1 ? (inputs[0]?.ref ?? null) : null;
      this.#run(
        "INSERT INTO runs (id, thread_id, status, repos, task_types, task_ref, parent_thread_id, created_at) VALUES (?, NULL, ?, ?, ?, ?, ?, ?)",
        runId,
        "submitted",
        JSON.stringify(repos),
        JSON.stringify(taskTypes),
        firstRef,
        parentThreadId,
        now,
      );
      const ids = inputs.map((input) => {
        const repo = repos.find((r) => r.projectId === input.projectId);
        if (!repo) {
          throw new Error(`"${input.title}": ${input.projectId} is not an allowed repo. Allowed: ${repos.map((r) => r.projectId).join(", ")}.`);
        }
        const allowed = taskTypes.filter((t) => t.projectId === null || t.projectId === input.projectId);
        for (const stage of input.stages) {
          if (!allowed.some((t) => t.name === stage.do)) {
            throw new Error(`"${input.title}": unknown stage "${stage.do}". Known here: ${allowed.map((t) => t.name).join(", ")}.`);
          }
        }
        if (input.stages.length < 2 || input.stages.at(-1)?.do !== REVIEW || input.stages[0]?.do === REVIEW) {
          throw new Error(`"${input.title}": start with a work stage and end with "${REVIEW}".`);
        }
        if (input.ref !== undefined) {
          const clash = this.#get<Order>("SELECT * FROM orders WHERE ref = ? AND status != ?", input.ref, "done");
          if (clash || seen.has(input.ref)) {
            throw new Error(`"${input.title}": ${input.ref} already has an order${clash ? ` (${clash.id}, ${clash.status})` : " in this list"}.`);
          }
          seen.add(input.ref);
        }
        const id = shortId();
        this.#run(
          `INSERT INTO orders (id, run_id, ref, title, rationale, project_id, host_id, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          runId,
          input.ref ?? null,
          input.title,
          input.rationale,
          input.projectId,
          repo.hostId,
          status,
          now,
          now,
        );
        input.stages.forEach((stage, idx) =>
          this.#run("INSERT INTO stages (order_id, idx, do, prompt) VALUES (?, ?, ?, ?)", id, idx, stage.do, stage.prompt),
        );
        return id;
      });
      return { runId, orders: ids.map((id) => this.order(id)!) };
    })();
  }

  order(id: string): Order | null {
    return this.#get<Order>("SELECT * FROM orders WHERE id = ?", id) ?? null;
  }
  orders(limit = 50): Order[] {
    return this.#all("SELECT * FROM orders ORDER BY created_at DESC, rowid DESC LIMIT ?", limit);
  }
  ordersByRef(ref: string): Order[] {
    return this.#all("SELECT * FROM orders WHERE ref = ? ORDER BY created_at DESC, rowid DESC", ref);
  }
  activeOrderByRef(ref: string): Order | null {
    return this.#get<Order>("SELECT * FROM orders WHERE ref = ? AND status IN ('waiting','active') ORDER BY created_at DESC, rowid DESC LIMIT 1", ref) ?? null;
  }
  latestOrdersByRef(): Order[] {
    return this.#all(
      `SELECT o.* FROM orders o
       WHERE o.ref IS NOT NULL
         AND o.rowid = (SELECT MAX(o2.rowid) FROM orders o2 WHERE o2.ref = o.ref)
       ORDER BY o.updated_at DESC, o.rowid DESC`,
    );
  }
  setOrderRef(id: string, ref: string, syncedStatus: OrderStatus | null): void {
    this.#run("UPDATE orders SET ref = ?, synced_status = ?, updated_at = ? WHERE id = ?", ref, syncedStatus, this.#now(), id);
  }
  stages(orderId: string): Stage[] {
    return this.#all("SELECT * FROM stages WHERE order_id = ? ORDER BY idx", orderId);
  }
  attempts(orderId: string): Attempt[] {
    return this.#all("SELECT * FROM attempts WHERE order_id = ? ORDER BY created_at, rowid", orderId);
  }
  #setOrder(id: string, status: OrderStatus, note: string | null): void {
    this.#run("UPDATE orders SET status = ?, note = ?, updated_at = ? WHERE id = ?", status, note, this.#now(), id);
  }
  approve(id: string): void {
    this.#setOrder(id, "active", null);
  }
  /** Stops the order and returns the threads that were still working on it. */
  stop(id: string, note: string): string[] {
    return this.#db.transaction(() => {
      const live = this.#all<Attempt>(`SELECT * FROM attempts WHERE order_id = ? AND status IN ${LIVE}`, id);
      for (const attempt of live) this.#setAttempt(attempt.id, "lost", note);
      this.#setOrder(id, "stopped", note);
      return live.flatMap((a) => (a.thread_id === null ? [] : [a.thread_id]));
    })();
  }
  /** Gives a stopped order a clean failure count. Earlier reports stay. */
  retry(id: string): void {
    this.#run("UPDATE orders SET failures = 0 WHERE id = ?", id);
    this.#setOrder(id, "active", null);
  }

  /** Orders whose backlog item does not show their status yet. */
  unsynced(): Order[] {
    return this.#all("SELECT * FROM orders WHERE ref IS NOT NULL AND synced_status IS NOT status ORDER BY created_at, rowid");
  }
  setSynced(id: string, status: OrderStatus): void {
    this.#run("UPDATE orders SET synced_status = ? WHERE id = ?", status, id);
  }

  // Attempts

  runningCount(): number {
    return this.#get<{ n: number }>("SELECT count(*) AS n FROM attempts WHERE status = 'running'")!.n;
  }
  live(): Attempt[] {
    return this.#all(`SELECT * FROM attempts WHERE status IN ${LIVE} ORDER BY created_at`);
  }
  attemptByThread(threadId: string): Attempt | null {
    return this.#get<Attempt>("SELECT * FROM attempts WHERE thread_id = ?", threadId) ?? null;
  }
  /** Claims the oldest order with no live attempt. The claim precedes the spawn. */
  claimNext(): { order: Order; attempt: Attempt } | null {
    return this.#db.transaction(() => {
      const order = this.#get<Order>(
        `SELECT * FROM orders o WHERE status = 'active'
           AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.order_id = o.id AND a.status IN ${LIVE})
         ORDER BY created_at, rowid LIMIT 1`,
      );
      if (order === undefined) return null;
      const id = shortId();
      const kind: AttemptKind = order.failures >= MAX_FAILURES ? "diagnose" : "stage";
      this.#run(
        "INSERT INTO attempts (id, order_id, stage_index, kind, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'running', ?, ?)",
        id,
        order.id,
        order.stage_index,
        kind,
        this.#now(),
        this.#now(),
      );
      return { order, attempt: this.#get<Attempt>("SELECT * FROM attempts WHERE id = ?", id)! };
    })();
  }
  setAttemptThread(id: string, threadId: string): void {
    this.#run("UPDATE attempts SET thread_id = ?, updated_at = ? WHERE id = ?", threadId, this.#now(), id);
  }
  #setAttempt(id: string, status: AttemptStatus, report: string | null): void {
    this.#run("UPDATE attempts SET status = ?, report = COALESCE(?, report), updated_at = ? WHERE id = ?", status, report, this.#now(), id);
  }
  setStalled(id: string, note: string): void {
    this.#run("UPDATE attempts SET status = 'stalled', report = ?, updated_at = ? WHERE id = ? AND status = 'running'", note, this.#now(), id);
  }
  setRunning(id: string): void {
    this.#run("UPDATE attempts SET status = 'running', report = NULL, updated_at = ? WHERE id = ? AND status = 'stalled'", this.#now(), id);
  }
  addNudge(id: string): void {
    this.#run("UPDATE attempts SET nudges = nudges + 1, updated_at = ? WHERE id = ?", this.#now(), id);
  }
  setEnvironment(orderId: string, environmentId: string): void {
    this.#run("UPDATE orders SET environment_id = ? WHERE id = ?", environmentId, orderId);
  }

  /**
   * Records a verdict and moves the order. A failure sends it back to the last
   * work stage, so a rejected review is fixed by a new worker, not the reviewer.
   */
  finish(attempt: Attempt, verdict: "pass" | "fail", report: string, pr?: string): Order {
    return this.#db.transaction(() => {
      this.#setAttempt(attempt.id, verdict, report);
      const order = this.order(attempt.order_id)!;
      if (pr !== undefined) this.#run("UPDATE orders SET pr = ? WHERE id = ?", pr, order.id);
      if (attempt.kind === "diagnose") {
        this.#setOrder(order.id, "stopped", report);
      } else if (verdict === "pass") {
        const next = attempt.stage_index + 1;
        if (next >= this.stages(order.id).length) this.#setOrder(order.id, "done", null);
        else this.#run("UPDATE orders SET stage_index = ?, updated_at = ? WHERE id = ?", next, this.#now(), order.id);
      } else {
        let back = attempt.stage_index;
        const stages = this.stages(order.id);
        while (back > 0 && stages[back]?.do === REVIEW) back -= 1;
        this.#run("UPDATE orders SET stage_index = ?, failures = failures + 1, updated_at = ? WHERE id = ?", back, this.#now(), order.id);
      }
      return this.order(order.id)!;
    })();
  }

  // Pause

  paused(): boolean {
    return this.#get("SELECT 1 FROM flags WHERE key = 'paused'") !== undefined;
  }
  setPaused(paused: boolean): void {
    this.#run(paused ? "INSERT OR IGNORE INTO flags (key, value) VALUES ('paused', '1')" : "DELETE FROM flags WHERE key = 'paused'");
  }
}
