import { defineService, event, local, method, slot, state } from "@get-bb/plugin";
import { z } from "zod";

// External contracts for the bundled Tasks plugin (`builtin:tasks`, v1.0).

export const taskStatusSchema = z.enum([
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "done",
  "canceled",
]);
export type TaskStatus = z.infer<typeof taskStatusSchema>;

export const taskSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  number: z.number().int().positive(),
  key: z.string(),
  title: z.string(),
  description: z.string(),
  status: taskStatusSchema,
  priority: z.string(),
  dueDate: z.string().nullable(),
  parentTaskId: z.string().nullable(),
  position: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
  labelIds: z.array(z.string()),
});
export type BbTask = z.infer<typeof taskSchema>;

export const Tasks = defineService(
  "tasks",
  {
    get: state({ id: z.string(), output: taskSchema.nullable() }),
    byKey: state({ id: z.string(), output: taskSchema.nullable() }),
    list: state({
      input: z.object({
        projectId: z.string().optional(),
        statuses: z.array(taskStatusSchema).optional(),
      }),
      output: z.array(taskSchema),
    }),
    create: method({
      input: z.object({
        projectId: z.string(),
        title: z.string().min(1),
        description: z.string().optional(),
        status: taskStatusSchema.optional(),
      }),
      output: taskSchema,
    }),
    update: method({
      id: z.string(),
      input: z.object({
        title: z.string().min(1).optional(),
        description: z.string().optional(),
        status: taskStatusSchema.optional(),
      }),
      output: taskSchema,
    }),
    changed: event(z.object({ id: z.string(), projectId: z.string() })),
  },
  { version: "1.0" },
);

export const taskProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  prefix: z.string(),
  nextTaskNumber: z.number().int().positive(),
  color: z.string(),
  folderId: z.string().nullable(),
  linkedBbProjectId: z.string().nullable(),
  createdAt: z.string(),
});
export type BbTaskProject = z.infer<typeof taskProjectSchema>;

export const TasksUi = defineService(
  "tasks/ui",
  {
    listProjects: state({
      input: z.object({ folderId: z.string().nullable().optional() }),
      output: z.object({ projects: z.array(taskProjectSchema) }),
    }),
    taskThreadsAttach: method({
      input: z.object({ taskId: z.string(), threadId: z.string() }),
      output: z.object({ threadId: z.string() }),
    }),
  },
  { version: "1.0" },
);

export const TasksView = defineService(
  "tasks/view",
  {
    detailSection: slot<{ taskId: string }>(),
    rowBadge: slot<{ taskId: string }>(),
    openTask: local<(taskKey: string) => void>(),
  },
  { on: "app" },
);

// Noodle service exposed to Noodle's own UI and other plugins.

export const orderStatusSchema = z.enum(["waiting", "active", "done", "stopped"]);
export const attemptStatusSchema = z.enum(["running", "stalled", "pass", "fail", "lost"]);
export const attemptKindSchema = z.enum(["stage", "diagnose"]);

export const attemptSummarySchema = z.object({
  id: z.string(),
  stageIndex: z.number().int().nonnegative(),
  stageName: z.string(),
  kind: attemptKindSchema,
  status: attemptStatusSchema,
  threadId: z.string().nullable(),
  report: z.string().nullable(),
  updatedAt: z.number(),
});
export type AttemptSummary = z.infer<typeof attemptSummarySchema>;

export const orderSummarySchema = z.object({
  id: z.string(),
  runId: z.string(),
  ref: z.string().nullable(),
  title: z.string(),
  rationale: z.string(),
  projectId: z.string(),
  hostId: z.string(),
  status: orderStatusSchema,
  stageIndex: z.number().int().nonnegative(),
  failures: z.number().int().nonnegative(),
  pr: z.string().nullable(),
  note: z.string().nullable(),
  stages: z.array(z.string()),
  attempts: z.array(attemptSummarySchema),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type OrderSummary = z.infer<typeof orderSummarySchema>;

export const openRunSummarySchema = z.object({
  id: z.string(),
  threadId: z.string().nullable(),
  taskRef: z.string().nullable(),
  status: z.enum(["open", "submitted", "failed"]),
  createdAt: z.number(),
});
export type OpenRunSummary = z.infer<typeof openRunSummarySchema>;

export const repoSourceOptionSchema = z.object({
  hostId: z.string(),
  hostName: z.string(),
  path: z.string(),
  isDefault: z.boolean(),
});
export type RepoSourceOption = z.infer<typeof repoSourceOptionSchema>;

export const availableProjectSchema = z.object({
  projectId: z.string(),
  name: z.string(),
  sources: z.array(repoSourceOptionSchema),
  allowed: z.boolean(),
  selectedHostId: z.string().nullable(),
});
export type AvailableProject = z.infer<typeof availableProjectSchema>;

export const reposConfigSchema = z.object({
  projects: z.array(availableProjectSchema),
});
export type ReposConfig = z.infer<typeof reposConfigSchema>;

export const allowedRepoSummarySchema = z.object({
  projectId: z.string(),
  name: z.string(),
});

export const taskNoodleStateSchema = z.object({
  taskId: z.string(),
  taskKey: z.string().nullable(),
  linkedProjectId: z.string().nullable(),
  linkedProjectName: z.string().nullable(),
  linkedProjectAllowed: z.boolean(),
  linkedProjectSources: z.array(repoSourceOptionSchema),
  allowedRepos: z.array(allowedRepoSummarySchema),
  paused: z.boolean(),
  openRun: openRunSummarySchema.nullable(),
  orders: z.array(orderSummarySchema),
});
export type TaskNoodleState = z.infer<typeof taskNoodleStateSchema>;

export const taskBadgeSchema = z.object({
  kind: z.enum(["planning", "waiting", "active", "stalled", "done", "stopped"]),
  label: z.string(),
  orderId: z.string().nullable(),
});
export type TaskBadge = z.infer<typeof taskBadgeSchema>;

export const runForTaskInputSchema = z.object({
  projectId: z.string().startsWith("proj_").optional(),
  instructions: z.string().max(4000).optional(),
});

export const runForTaskOutputSchema = z.object({
  runId: z.string(),
  threadId: z.string(),
  taskKey: z.string(),
  projectId: z.string(),
});

export const allowRepoInputSchema = z.object({
  projectId: z.string().startsWith("proj_"),
  hostId: z.string().startsWith("host_").nullable().optional(),
});

export const Noodle = defineService(
  "poteto-noodle",
  {
    taskState: state({
      description: "Live Noodle state, open scheduler run, and orders for one bb Task.",
      id: z.string(),
      output: taskNoodleStateSchema,
    }),
    badges: state({
      description: "Compact Noodle status badges keyed by bb Task id.",
      output: z.record(z.string(), taskBadgeSchema),
    }),
    reposConfig: state({
      description: "All bb projects, their machine checkouts, and which ones Noodle is allowed to target.",
      output: reposConfigSchema,
    }),
    allowRepo: method({
      description: "Add or update an allowed bb project (and optional machine) in Noodle settings.",
      input: allowRepoInputSchema,
      output: reposConfigSchema,
    }),
    removeRepo: method({
      description: "Remove a bb project from Noodle's allowed repos.",
      id: z.string(),
      output: reposConfigSchema,
    }),
    runForTask: method({
      description: "Launch a Noodle scheduler run directly for one bb Task.",
      id: z.string(),
      input: runForTaskInputSchema.optional(),
      output: runForTaskOutputSchema,
    }),
    approve: method({
      description: "Approve a waiting Noodle order.",
      id: z.string(),
      output: orderSummarySchema,
    }),
    retry: method({
      description: "Retry a stopped Noodle order with fresh agents.",
      id: z.string(),
      output: orderSummarySchema,
    }),
    stop: method({
      description: "Stop a waiting or active Noodle order.",
      id: z.string(),
      output: orderSummarySchema,
    }),
  },
  {
    description: "Run and control Noodle orders from bb Tasks or other plugins.",
    version: "1.0",
  },
);
