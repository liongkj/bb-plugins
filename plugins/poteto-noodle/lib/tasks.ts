// Keeps bb Tasks items and Noodle orders synchronized in both directions.
import type { Client } from "@get-bb/plugin";
import type { BbTask, BbTaskProject, TaskStatus, Tasks, TasksUi } from "../contract.ts";
import type { Order, OrderStatus, Stage } from "./store.ts";

export type TasksClient = Client<typeof Tasks, "server">;
export type TasksUiClient = Client<typeof TasksUi, "server">;

/** waiting leaves an existing task alone; backlog means a person must look before it is ready again. */
const TASK_STATUS: Record<OrderStatus, TaskStatus | null> = {
  waiting: null,
  active: "in_progress",
  done: "in_review",
  stopped: "backlog",
};

const TASK_KEY_RE = /^([A-Z][A-Z0-9]{0,9})-\d+$/;

/** Returns the ref if it is a valid bb Tasks key (such as GUI-12). */
export function anyTaskKey(ref: string | null): string | null {
  return ref !== null && TASK_KEY_RE.test(ref) ? ref : null;
}

/** The order's ref when it is a task in one of the configured trackers, such as GUI-12. */
export function taskKey(ref: string | null, trackers: string): string | null {
  const prefix = ref === null ? null : TASK_KEY_RE.exec(ref)?.[1];
  return prefix && parseTrackers(trackers).includes(prefix) ? ref : null;
}

export function parseTrackers(trackers: string): string[] {
  return trackers
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function findTrackerProjectForRepo(
  projects: readonly BbTaskProject[],
  bbProjectId: string,
  trackers: string,
): BbTaskProject | null {
  const matches = projects.filter((p) => p.linkedBbProjectId === bbProjectId);
  if (matches.length === 0) return null;
  const preferred = parseTrackers(trackers);
  const inTrackers = matches.find((p) => preferred.includes(p.prefix));
  return inTrackers ?? matches[0] ?? null;
}

export async function syncTask(tasks: TasksClient, key: string, order: OrderStatus): Promise<void> {
  const status = TASK_STATUS[order];
  if (status === null) return;
  const task = await tasks.byKey(key);
  // A person closed it: that decision wins.
  if (task === null || task.status === status || task.status === "done" || task.status === "canceled") return;
  await tasks.update(task.id, { status });
}

export async function createTaskForOrder(
  tasks: TasksClient,
  tasksUi: TasksUiClient,
  input: { order: Order; stages: Stage[]; trackers: string },
): Promise<BbTask | null> {
  const { projects } = await tasksUi.listProjects({});
  const tracker = findTrackerProjectForRepo(projects, input.order.project_id, input.trackers);
  if (tracker === null) return null;
  const stageList = input.stages.map((s, idx) => `${idx + 1}. **${s.do}**: ${s.prompt}`).join("\n");
  const description = [
    `Created automatically by Noodle order \`${input.order.id}\`.`,
    input.order.rationale ? `**Rationale:** ${input.order.rationale}` : null,
    stageList ? `### Stages\n${stageList}` : null,
  ]
    .filter((part) => part !== null)
    .join("\n\n");
  const status: TaskStatus = input.order.status === "waiting" ? "todo" : "in_progress";
  return await tasks.create({
    projectId: tracker.id,
    title: input.order.title,
    description,
    status,
  });
}

export async function attachThreadToTask(
  tasks: TasksClient,
  tasksUi: TasksUiClient,
  key: string,
  threadId: string,
): Promise<void> {
  const task = await tasks.byKey(key);
  if (task === null) return;
  await tasksUi.taskThreadsAttach({ taskId: task.id, threadId });
}
