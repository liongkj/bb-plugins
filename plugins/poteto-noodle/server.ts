import { readFile } from "node:fs/promises";
// Noodle: a scheduler agent turns a backlog into orders, and each stage of an
// order runs in its own bb thread. lib/store.ts owns the state; this file moves
// it when threads report, stop or fail, and syncs bidirectionally with bb Tasks.
import { Agents, Background, Cli, Files, Hosts, Projects, Storage, Threads } from "@get-bb/plugin";
import { CliError, Refusal, cliCommand, defineCli, definePlugin } from "@get-bb/plugin/server";
import { z } from "zod";
import {
  Noodle,
  Tasks,
  TasksUi,
  type AvailableProject,
  type OrderSummary,
  type ReposConfig,
  type RepoSourceOption,
  type TaskBadge,
  type TaskNoodleState,
} from "./contract.ts";
import { NUDGE, diagnosePrompt, schedulerPrompt, stagePrompt, type TaskLaunchFocus } from "./lib/prompts.ts";
import {
  BUILT_IN_TASK_TYPES,
  EXECUTE,
  REVIEW,
  parseRepos,
  parseSchedulable,
  reposSettingSchema,
  type Repo,
  type TaskType,
} from "./lib/repos.ts";
import { MIGRATIONS, Store, type Attempt, type Order } from "./lib/store.ts";
import {
  anyTaskKey,
  attachThreadToTask,
  createTaskForOrder,
  syncTask,
  type TasksClient,
  type TasksUiClient,
} from "./lib/tasks.ts";

const SUBMIT = "poteto_noodle_submit_orders";
const FINISH = "poteto_noodle_finish_stage";
const MAX_NUDGES = 2;
/** A thread is briefly idle around a new message, so the sweep skips fresh ones. */
const SETTLE_MS = 2 * 60_000;

const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export default definePlugin({
  inject: [Agents, Background, Cli, Files, Hosts, Projects, Storage, Threads],
  optional: [Tasks, TasksUi],
  provides: [Noodle],
  settings: {
    repos: {
      type: "string",
      label: "Allowed repos",
      description: 'Orders may only target these bb projects. JSON list: [{"projectId":"proj_abc","hostId":"host_abc"}]. Without hostId, the project\'s default machine is used.',
      default: "[]",
      multiline: true,
      schema: reposSettingSchema,
      live: true,
    },
    trackers: {
      type: "string",
      label: "Backlog projects",
      description: "bb Tasks prefixes the scheduler reads, such as AVA, GO. It picks only tasks in todo, and noodle moves them to in_progress, in_review or back to backlog.",
      default: "",
      live: true,
    },
    mode: {
      type: "select",
      label: "Mode",
      description: "auto starts accepted orders. manual waits for `bb poteto-noodle approve`. Neither ever merges.",
      options: ["auto", "manual"] as const,
      default: "auto",
      live: true,
    },
    maxParallel: {
      type: "number",
      label: "Stages at the same time",
      default: 2,
      schema: z.number().int().min(1).max(8),
      live: true,
    },
    provider: { type: "string", label: "Stage agent provider", description: "Provider used for execute, review and diagnosis stages.", default: "claude-code", live: true },
    model: { type: "string", label: "Stage model", description: "Model used for execute, review and diagnosis stages.", default: "claude-opus-5-6", live: true },
    schedulerProvider: { type: "string", label: "Scheduler provider", description: "Optional provider override for the scheduler thread (e.g. acp-antigravity). Leave blank to use Stage agent provider.", default: "", live: true },
    schedulerModel: { type: "string", label: "Scheduler model", description: "Optional model override for the scheduler thread (e.g. gemini-4-neon). Leave blank to use Stage model.", default: "", live: true },
    schedulerEffort: { type: "string", label: "Scheduler effort", description: "Optional reasoning effort override for the scheduler thread. Leave blank to use Judge effort.", default: "", live: true },
    workEffort: { type: "string", label: "Effort for work stages", default: "medium", live: true },
    judgeEffort: { type: "string", label: "Effort for scheduling, review and diagnosis", default: "high", live: true },
    permissionMode: {
      type: "select",
      label: "Permission mode",
      description: "Nobody answers approval prompts in these threads.",
      options: ["accept-edits", "auto", "full"] as const,
      default: "auto",
      live: true,
    },
  },
  apply(ctx) {
    const db = ctx.storage.sqlite();
    ctx.storage.migrate(db, MIGRATIONS);
    const store = new Store(db);

    let tasksClient: TasksClient | null = null;
    let tasksUiClient: TasksUiClient | null = null;
    const keyToTaskId = new Map<string, string>();

    function describeOrder(order: Order): OrderSummary {
      const stages = store.stages(order.id);
      const stageNames = stages.map((s) => s.do);
      const attempts = store.attempts(order.id).map((a) => ({
        id: a.id,
        stageIndex: a.stage_index,
        stageName: a.kind === "diagnose" ? "diagnose" : (stageNames[a.stage_index] ?? `stage ${a.stage_index + 1}`),
        kind: a.kind,
        status: a.status,
        threadId: a.thread_id,
        report: a.report,
        updatedAt: a.updated_at,
      }));
      return {
        id: order.id,
        runId: order.run_id,
        ref: order.ref,
        title: order.title,
        rationale: order.rationale,
        projectId: order.project_id,
        hostId: order.host_id,
        status: order.status,
        stageIndex: order.stage_index,
        failures: order.failures,
        pr: order.pr,
        note: order.note,
        stages: stageNames,
        attempts,
        createdAt: order.created_at,
        updatedAt: order.updated_at,
      };
    }

    function badgeForOrder(order: Order): TaskBadge {
      if (order.status === "waiting") return { kind: "waiting", label: "Noodle: approve", orderId: order.id };
      if (order.status === "done") return { kind: "done", label: "Noodle: ready", orderId: order.id };
      if (order.status === "stopped") return { kind: "stopped", label: "Noodle: stopped", orderId: order.id };
      const attempts = store.attempts(order.id);
      const latest = attempts.at(-1);
      if (latest?.status === "stalled") return { kind: "stalled", label: "Noodle: stalled", orderId: order.id };
      if (latest?.kind === "diagnose" && latest.status === "running") {
        return { kind: "active", label: "Noodle: diagnosing", orderId: order.id };
      }
      const stages = store.stages(order.id);
      const current = stages[order.stage_index]?.do ?? "running";
      return { kind: "active", label: `Noodle: ${current}`, orderId: order.id };
    }

    let refreshUi = () => {};

    async function bestEffortAttach(key: string | null, threadId: string): Promise<void> {
      if (key === null || tasksClient === null || tasksUiClient === null) return;
      try {
        await attachThreadToTask(tasksClient, tasksUiClient, key, threadId);
      } catch (error) {
        ctx.log.warn(`attach ${threadId} -> ${key}: ${message(error)}`);
      }
    }

    // Threads

    async function spawn(input: {
      title: string;
      prompt: string;
      projectId: string;
      environment: { reuse: string } | { hostId: string };
      effort: string;
      role: "scheduler" | "stage";
      parent: string | null;
    }): Promise<string> {
      const s = ctx.settings;
      const isScheduler = input.role === "scheduler";
      const providerId = isScheduler && s.schedulerProvider.trim() ? s.schedulerProvider.trim() : s.provider;
      const model = isScheduler && s.schedulerModel.trim() ? s.schedulerModel.trim() : s.model;
      const reasoningLevel = isScheduler && s.schedulerEffort.trim() ? s.schedulerEffort.trim() : input.effort;
      const thread = await ctx.threads.spawn({
        projectId: input.projectId,
        title: input.title,
        prompt: input.prompt,
        environment:
          "reuse" in input.environment
            ? { type: "reuse", environmentId: input.environment.reuse }
            : {
                type: "provider",
                environmentProviderId: "git-worktree",
                machine: { type: "existing", hostId: input.environment.hostId },
                inputs: { branch: { kind: "default" } },
              },
        providerId,
        model,
        reasoningLevel,
        permissionMode: s.permissionMode as "accept-edits" | "auto" | "full",
        ...(input.parent === null ? {} : { parentThreadId: input.parent }),
        pluginMetadata: { role: input.role },
      });
      return thread.id;
    }

    async function stageParent(order: Order): Promise<string | null> {
      const run = store.run(order.run_id);
      const threadId = run?.thread_id ?? run?.parent_thread_id ?? null;
      if (threadId === null) return null;
      try {
        const thread = await ctx.threads.get(threadId);
        return thread.archivedAt === null && thread.deletedAt === null ? threadId : null;
      } catch (error) {
        ctx.log.warn(`parent ${threadId}: ${message(error)}`);
        return null;
      }
    }

    // Dispatch. One pass at a time, so two events never overfill the slots.

    let queue: Promise<void> = Promise.resolve();
    function dispatch(): Promise<void> {
      queue = queue
        .then(dispatchPass)
        .then(syncPass)
        .catch((error: unknown) => ctx.log.error(`dispatch: ${message(error)}`))
        .finally(() => refreshUi());
      return queue;
    }

    async function syncPass(): Promise<void> {
      if (tasksClient === null) return;
      for (const order of store.unsynced()) {
        const key = anyTaskKey(order.ref);
        if (key === null) continue;
        try {
          await syncTask(tasksClient, key, order.status);
          store.setSynced(order.id, order.status);
        } catch (error) {
          ctx.log.warn(`task ${key}: ${message(error)}`);
        }
      }
    }

    async function dispatchPass(): Promise<void> {
      const s = ctx.settings;
      while (!store.paused() && store.runningCount() < s.maxParallel) {
        const claim = store.claimNext();
        if (claim === null) return;
        const { order, attempt } = claim;
        const stages = store.stages(order.id);
        const stage = stages[attempt.stage_index]!;
        const earlier = store.attempts(order.id);
        const diagnose = attempt.kind === "diagnose";
        const key = anyTaskKey(order.ref);
        try {
          const threadId = await spawn({
            title: `poteto-noodle ${diagnose ? "diagnose" : stage.do}: ${order.title}`,
            prompt: diagnose
              ? diagnosePrompt(order, stages, earlier, key)
              : stagePrompt(order, stage, earlier, key),
            projectId: order.project_id,
            environment: order.environment_id ? { reuse: order.environment_id } : { hostId: order.host_id },
            effort: diagnose || stage.do === REVIEW ? s.judgeEffort : s.workEffort,
            role: "stage",
            parent: await stageParent(order),
          });
          store.setAttemptThread(attempt.id, threadId);
          void bestEffortAttach(key, threadId);
          if (store.order(order.id)?.status === "stopped") await stopThreads([threadId]);
        } catch (error) {
          store.stop(order.id, `Could not start a thread: ${message(error)}`);
          ctx.log.warn(`order ${order.id}: ${message(error)}`);
        }
      }
    }

    async function stopThreads(threadIds: string[]): Promise<void> {
      for (const threadId of threadIds) {
        try {
          await ctx.threads.stop(threadId);
        } catch (error) {
          ctx.log.warn(`stop ${threadId}: ${message(error)}`);
        }
      }
    }

    // Thread outcomes

    async function onIdle(threadId: string): Promise<void> {
      const run = store.runByThread(threadId);
      if (run?.status === "open") {
        store.closeRun(run.id, "failed", "The scheduler ended without submitting orders.");
        refreshUi();
      }
      const attempt = store.attemptByThread(threadId);
      if (attempt?.status !== "running") return;
      if (attempt.nudges < MAX_NUDGES) {
        store.addNudge(attempt.id);
        await ctx.threads.send(threadId, NUDGE);
        return;
      }
      store.finish(attempt, "fail", "The agent stopped without a verdict.");
      await dispatch();
    }

    async function onFailed(threadId: string, error: string | null): Promise<void> {
      const run = store.runByThread(threadId);
      if (run) {
        store.closeRun(run.id, "failed", error ?? "The scheduler thread failed.");
        refreshUi();
      }
      const attempt = store.attemptByThread(threadId);
      if (attempt) store.setStalled(attempt.id, error ?? "The thread failed.");
      await dispatch();
    }

    async function onGone(threadId: string, how: string): Promise<void> {
      const run = store.runByThread(threadId);
      if (run) {
        store.closeRun(run.id, "failed", `The scheduler thread was ${how}.`);
        refreshUi();
      }
      const attempt = store.attemptByThread(threadId);
      if (attempt?.status !== "running" && attempt?.status !== "stalled") return;
      store.stop(attempt.order_id, `Its thread was ${how}.`);
      await dispatch();
    }

    ctx.on("threads/idle", ({ thread }) => onIdle(thread.id));
    ctx.on("threads/failed", ({ thread, error }) => onFailed(thread.id, error));
    ctx.on("threads/archived", ({ thread }) => onGone(thread.id, "archived"));
    ctx.on("threads/deleted", ({ thread }) => onGone(thread.id, "deleted"));
    ctx.on("threads/active", ({ thread }) => {
      const attempt = store.attemptByThread(thread.id);
      if (attempt) {
        store.setRunning(attempt.id);
        refreshUi();
      }
    });

    // Events are not replayed after a restart, so a sweep compares with the real threads.
    async function sweep(): Promise<void> {
      const openRun = store.openRun();
      const watched = [
        ...(openRun
          ? [
              {
                threadId: openRun.thread_id,
                since: openRun.created_at,
                lost: () => store.closeRun(openRun.id, "failed", "bb restarted while the scheduler was starting."),
              },
            ]
          : []),
        ...store.live().map((a: Attempt) => ({
          threadId: a.thread_id,
          since: a.updated_at,
          lost: () =>
            void store.stop(
              a.order_id,
              "bb restarted while a stage was starting. Check for a stray thread, then use `bb poteto-noodle retry`.",
            ),
        })),
      ].filter((w) => Date.now() - w.since > SETTLE_MS);
      for (const { threadId, lost } of watched) {
        if (threadId === null) {
          lost();
          continue;
        }
        try {
          const thread = await ctx.threads.get(threadId);
          if (thread.deletedAt !== null) await onGone(threadId, "deleted");
          else if (thread.archivedAt !== null) await onGone(threadId, "archived");
          else if (thread.status === "error") await onFailed(threadId, null);
          else if (thread.status === "idle" && thread.queuedMessageCount === 0) await onIdle(threadId);
        } catch (error) {
          ctx.log.warn(`sweep ${threadId}: ${message(error)}`);
        }
      }
      await dispatch();
    }
    ctx.background.schedule("sweep", "*/5 * * * *", sweep);

    // Tools

    const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

    const orderInputSchema = z.object({
      projectId: z.string().describe("One allowed repo. Split work that spans repos into one order each."),
      ref: z.string().min(1).optional().describe("Backlog key such as AVA-12. Stops the same item being ordered twice."),
      title: z.string().min(1).max(120),
      rationale: z.string().min(1).describe("Why this, and why now"),
      stages: z.array(z.object({ do: z.string().describe("A stage type"), prompt: z.string().min(1) })).min(2).max(6),
    });

    async function postSubmitSync(created: Order[], attachThreadId: string | null): Promise<Order[]> {
      if (tasksClient !== null && tasksUiClient !== null) {
        for (const order of created) {
          if (order.ref === null) {
            try {
              const task = await createTaskForOrder(tasksClient, tasksUiClient, {
                order,
                stages: store.stages(order.id),
                trackers: ctx.settings.trackers,
              });
              if (task !== null) {
                store.setOrderRef(order.id, task.key, order.status);
                keyToTaskId.set(task.key, task.id);
                if (attachThreadId !== null) {
                  void bestEffortAttach(task.key, attachThreadId);
                }
              }
            } catch (error) {
              ctx.log.warn(`auto-create task for order ${order.id}: ${message(error)}`);
            }
          } else if (attachThreadId !== null) {
            void bestEffortAttach(anyTaskKey(order.ref), attachThreadId);
          }
        }
      }
      refreshUi();
      void dispatch();
      return created.map((o) => store.order(o.id) ?? o);
    }

    ctx.agents.tool({
      name: SUBMIT,
      description: "Submit the noodle orders you chose. Call it once. An empty list means nothing is worth doing now.",
      input: z.object({
        orders: z
          .array(
            z.object({
              projectId: z.string().describe("One allowed repo. Split work that spans repos into one order each."),
              ref: z.string().min(1).optional().describe("Backlog key such as AVA-12. Stops the same item being ordered twice."),
              title: z.string().min(1).max(120),
              rationale: z.string().min(1).describe("Why this, and why now"),
              stages: z.array(z.object({ do: z.string().describe("A stage type"), prompt: z.string().min(1) })).min(2).max(6),
            }),
          )
          .max(5),
      }),
      async execute({ orders }, { threadId }) {
        const run = store.runByThread(threadId);
        if (run === null) return fail("Only the noodle scheduler thread can submit orders.");
        let created: Order[];
        try {
          created = store.submit(run, orders, ctx.settings.mode === "manual" ? "waiting" : "active");
        } catch (error) {
          return fail(message(error));
        }
        const refreshed = await postSubmitSync(created, run.thread_id);
        return refreshed.length === 0
          ? "No orders. This run is complete."
          : `Accepted: ${refreshed.map((o) => `${o.id}${o.ref ? ` [${o.ref}]` : ""} (${o.status})`).join(", ")}. You are done.`;
      },
    });

    ctx.agents.tool({
      name: FINISH,
      description: "Give the verdict for this noodle stage. Call it once, as your last action.",
      input: z.object({
        verdict: z.enum(["pass", "fail"]),
        report: z.string().min(1).max(20_000).describe("What you did, what you ran and its real result, what you did not check"),
        pr: z.string().regex(PR_URL).optional().describe("GitHub pull request URL. Required when an execute stage passes."),
      }),
      async execute({ verdict, report, pr }, { threadId }) {
        const attempt = store.attemptByThread(threadId);
        if (attempt === null) return fail("This thread does not run a noodle stage.");
        if (attempt.status !== "running" && attempt.status !== "stalled") return fail(`This stage already ended (${attempt.status}).`);
        const stage = store.stages(attempt.order_id)[attempt.stage_index]!;
        if (attempt.kind === "stage" && stage.do === EXECUTE && verdict === "pass" && pr === undefined) {
          return fail("An execute stage passes only with its pull request URL in `pr`.");
        }
        // Later stages must run in this worktree, so do not move on without it.
        const { environmentId } = await ctx.threads.get(threadId);
        if (environmentId === null) return fail("bb does not report this thread\'s worktree yet. Call this tool again.");
        // The order can be stopped, or a second call can land, during that request.
        const current = store.attemptByThread(threadId);
        if (current?.status !== "running" && current?.status !== "stalled") return fail("This stage already ended.");
        store.setEnvironment(attempt.order_id, environmentId);
        const order = store.finish(attempt, verdict, report, pr);
        refreshUi();
        void dispatch();
        return `Recorded. Order ${order.id} is ${order.status}. Stop here.`;
      },
    });

    ctx.on("agents/configure", (context) => {
      const role = context.pluginMetadata.role;
      return {
        tools: role === "scheduler" ? [SUBMIT] : role === "stage" ? [FINISH] : [],
        skills: role === "scheduler" ? ["poteto-noodle-schedule"] : role === "stage" ? [] : ["poteto-noodle"],
      };
    });

    // Repos & runs

    async function resolveRepos(only: string | undefined): Promise<{ repos: Required<Repo>[]; names: Map<string, string>; taskTypes: TaskType[] }> {
      const allowed = parseRepos(ctx.settings.repos);
      const projects = await ctx.projects.list();
      const names = new Map(projects.map((p) => [p.id, p.name]));
      const chosen = only === undefined ? allowed : allowed.filter((r) => r.projectId === only || names.get(r.projectId) === only);
      if (chosen.length === 0) {
        throw new CliError(only === undefined ? "no allowed repos" : `${only} is not an allowed repo`, {
          code: "repo_not_allowed",
          hint: "Add it with .",
        });
      }
      const repos: Required<Repo>[] = [];
      const taskTypes = [...BUILT_IN_TASK_TYPES];
      for (const repo of chosen) {
        const sources = projects.find((p) => p.id === repo.projectId)?.sources ?? [];
        const source = repo.hostId ? sources.find((s) => s.hostId === repo.hostId) : (sources.find((s) => s.isDefault) ?? sources[0]);
        if (!source) throw new CliError(`${repo.projectId} has no checkout${repo.hostId ? ` on ${repo.hostId}` : ""}`, { code: "no_checkout" });
        repos.push({ projectId: repo.projectId, hostId: source.hostId });
        taskTypes.push(...(await repoTaskTypes(repo.projectId, source.hostId, source.path)));
      }
      return { repos, names, taskTypes };
    }

    async function repoTaskTypes(projectId: string, hostId: string, root: string): Promise<TaskType[]> {
      const dir = `${root}/.agents/skills`;
      try {
        const { files } = await ctx.files.onHost(hostId).list({ path: dir, query: "SKILL.md", limit: 200 });
        const found: TaskType[] = [];
        for (const file of files.filter((f) => f.name === "SKILL.md")) {
          const path = file.path.startsWith("/") ? file.path : `${dir}/${file.path}`;
          const type = parseSchedulable((await ctx.files.onHost(hostId).read({ path })).content, projectId);
          if (type && !BUILT_IN_TASK_TYPES.some((t) => t.name === type.name)) found.push(type);
        }
        return found;
      } catch (error) {
        ctx.log.warn(`skills of ${projectId}: ${message(error)}`);
        return [];
      }
    }

    async function startSchedulerRun(input: {
      repo?: string | undefined;
      focus?: string | null;
      taskFocus?: TaskLaunchFocus | null;
      parentThreadId?: string | null;
    }): Promise<{ runId: string; threadId: string; projectId: string }> {
      const { repos, names, taskTypes } = await resolveRepos(input.repo);
      const s = ctx.settings;
      const open = store.openRun();
      if (open) {
        throw new CliError(`run ${open.id} is still open`, { code: "run_open", hint: "See `bb poteto-noodle status`." });
      }
      const taskRef = input.taskFocus?.key ?? null;
      const runId = store.createRun(repos, taskTypes, taskRef);
      try {
        const threadId = await spawn({
          title: taskRef ? `poteto-noodle schedule: ${taskRef}` : "poteto-noodle schedule",
          prompt: schedulerPrompt({
            run: { repos, taskTypes },
            names,
            focus: input.focus ?? null,
            taskFocus: input.taskFocus ?? null,
            trackers: s.trackers,
            orders: store.orders(20),
            slots: Math.max(0, s.maxParallel - store.runningCount()),
          }),
          projectId: repos[0]!.projectId,
          environment: { hostId: repos[0]!.hostId },
          effort: s.judgeEffort,
          role: "scheduler",
          parent: input.parentThreadId ?? null,
        });
        store.setRunThread(runId, threadId);
        refreshUi();
        return { runId, threadId, projectId: repos[0]!.projectId };
      } catch (error) {
        store.closeRun(runId, "failed", message(error));
        refreshUi();
        throw error;
      }
    }

    function requireOrder(id: string, ...statuses: Order["status"][]): Order {
      const order = store.order(id);
      if (order === null) throw new CliError(`no order ${id}`, { code: "order_not_found", hint: "Run `bb poteto-noodle status`." });
      if (!statuses.includes(order.status)) throw new CliError(`order ${id} is ${order.status}`, { code: "wrong_status" });
      return order;
    }

    function requireOrderRefusal(id: string, ...statuses: Order["status"][]): Order {
      const order = store.order(id);
      if (order === null) throw new Refusal({ code: "not_found", message: `No order ${id}.` });
      if (!statuses.includes(order.status)) {
        throw new Refusal({ code: "conflict", message: `Order ${id} is ${order.status}.` });
      }
      return order;
    }

    // Noodle service (for Tasks UI and other plugins)

    async function loadHostNames(): Promise<Map<string, string>> {
      try {
        const hosts = await ctx.hosts.list();
        return new Map(hosts.map((h) => [h.id, h.name]));
      } catch (error) {
        ctx.log.warn(`hosts.list: ${message(error)}`);
        return new Map();
      }
    }

    async function buildReposConfig(): Promise<ReposConfig> {
      const [bbProjects, hostNames] = await Promise.all([ctx.projects.list(), loadHostNames()]);
      const allowed = parseRepos(ctx.settings.repos);
      const allowedMap = new Map(allowed.map((r) => [r.projectId, r]));
      const projects: AvailableProject[] = bbProjects
        .map((p) => {
          const entry = allowedMap.get(p.id);
          const sources: RepoSourceOption[] = (p.sources ?? []).map((src) => ({
            hostId: src.hostId,
            hostName: hostNames.get(src.hostId) ?? src.hostId,
            path: src.path,
            isDefault: src.isDefault,
          }));
          return {
            projectId: p.id,
            name: p.name,
            sources,
            allowed: entry !== undefined,
            selectedHostId: entry?.hostId ?? null,
          };
        })
        .sort((a, b) => Number(b.allowed) - Number(a.allowed) || a.name.localeCompare(b.name));
      return { projects };
    }

    const noodleService = ctx.provide(Noodle, {
      async taskState(taskId): Promise<TaskNoodleState> {
        const allowed = parseRepos(ctx.settings.repos);
        const bbProjects = await ctx.projects.list();
        const projectNames = new Map(bbProjects.map((p) => [p.id, p.name]));
        const allowedRepos = allowed.map((r) => ({
          projectId: r.projectId,
          name: projectNames.get(r.projectId) ?? r.projectId,
        }));
        const open = store.openRun();
        const openRun = open
          ? {
              id: open.id,
              threadId: open.thread_id,
              taskRef: open.task_ref,
              status: open.status,
              createdAt: open.created_at,
            }
          : null;

        if (tasksClient === null) {
          return {
            taskId,
            taskKey: null,
            linkedProjectId: null,
            linkedProjectName: null,
            linkedProjectAllowed: false,
            linkedProjectSources: [],
            allowedRepos,
            paused: store.paused(),
            openRun,
            orders: [],
          };
        }

        const task = await tasksClient.get(taskId);
        if (task === null) {
          return {
            taskId,
            taskKey: null,
            linkedProjectId: null,
            linkedProjectName: null,
            linkedProjectAllowed: false,
            linkedProjectSources: [],
            allowedRepos,
            paused: store.paused(),
            openRun,
            orders: [],
          };
        }
        keyToTaskId.set(task.key, task.id);

        let linkedProjectId: string | null = null;
        if (tasksUiClient !== null) {
          try {
            const { projects } = await tasksUiClient.listProjects({});
            linkedProjectId = projects.find((p) => p.id === task.projectId)?.linkedBbProjectId ?? null;
          } catch (error) {
            ctx.log.warn(`listProjects: ${message(error)}`);
          }
        }
        const linkedProject = linkedProjectId ? bbProjects.find((p) => p.id === linkedProjectId) : undefined;
        const linkedProjectName = linkedProjectId ? (linkedProject?.name ?? linkedProjectId) : null;
        const linkedProjectAllowed =
          linkedProjectId !== null && allowed.some((r) => r.projectId === linkedProjectId);
        let linkedProjectSources: RepoSourceOption[] = [];
        if (linkedProject && !linkedProjectAllowed) {
          const hostNames = await loadHostNames();
          linkedProjectSources = (linkedProject.sources ?? []).map((src) => ({
            hostId: src.hostId,
            hostName: hostNames.get(src.hostId) ?? src.hostId,
            path: src.path,
            isDefault: src.isDefault,
          }));
        }

        return {
          taskId,
          taskKey: task.key,
          linkedProjectId,
          linkedProjectName,
          linkedProjectAllowed,
          linkedProjectSources,
          allowedRepos,
          paused: store.paused(),
          openRun,
          orders: store.ordersByRef(task.key).map(describeOrder),
        };
      },

      async badges(): Promise<Record<string, TaskBadge>> {
        if (tasksClient === null) return {};
        const result: Record<string, TaskBadge> = {};
        const resolveId = async (key: string): Promise<string | null> => {
          const cached = keyToTaskId.get(key);
          if (cached !== undefined) return cached;
          try {
            const task = await tasksClient!.byKey(key);
            if (task === null) return null;
            keyToTaskId.set(key, task.id);
            return task.id;
          } catch {
            return null;
          }
        };

        for (const order of store.latestOrdersByRef()) {
          const key = anyTaskKey(order.ref);
          if (key === null) continue;
          const id = await resolveId(key);
          if (id !== null) result[id] = badgeForOrder(order);
        }

        const open = store.openRun();
        const openKey = open ? anyTaskKey(open.task_ref) : null;
        if (openKey !== null) {
          const id = await resolveId(openKey);
          if (id !== null) {
            result[id] = { kind: "planning", label: "Noodle: planning", orderId: null };
          }
        }
        return result;
      },

      async reposConfig(): Promise<ReposConfig> {
        return await buildReposConfig();
      },

      async allowRepo(input): Promise<ReposConfig> {
        const bbProjects = await ctx.projects.list();
        const project = bbProjects.find((p) => p.id === input.projectId);
        if (!project) {
          throw new Refusal({ code: "not_found", message: `Project ${input.projectId} was not found.` });
        }
        const sources = project.sources ?? [];
        if (sources.length === 0) {
          throw new Refusal({
            code: "invalid",
            message: `Project "${project.name}" has no machine checkout yet.`,
          });
        }
        const hostId = input.hostId ?? undefined;
        if (hostId !== undefined && !sources.some((src) => src.hostId === hostId)) {
          throw new Refusal({
            code: "invalid",
            message: `Project "${project.name}" has no checkout on ${hostId}.`,
          });
        }
        const current = parseRepos(ctx.settings.repos);
        const entry: Repo = hostId ? { projectId: input.projectId, hostId } : { projectId: input.projectId };
        const idx = current.findIndex((r) => r.projectId === input.projectId);
        const next = idx >= 0 ? current.map((r, i) => (i === idx ? entry : r)) : [...current, entry];
        await ctx.saveSettings({ repos: JSON.stringify(next) });
        refreshUi();
        return await buildReposConfig();
      },

      async removeRepo(projectId): Promise<ReposConfig> {
        const current = parseRepos(ctx.settings.repos);
        const next = current.filter((r) => r.projectId !== projectId);
        await ctx.saveSettings({ repos: JSON.stringify(next) });
        refreshUi();
        return await buildReposConfig();
      },

      async runForTask(taskId, input) {
        if (tasksClient === null) {
          throw new Refusal({ code: "invalid", message: "The Tasks plugin is not available." });
        }
        const task = await tasksClient.get(taskId);
        if (task === null) {
          throw new Refusal({ code: "not_found", message: `Task ${taskId} was not found.` });
        }
        keyToTaskId.set(task.key, task.id);

        const existing = store.activeOrderByRef(task.key);
        if (existing !== null) {
          throw new Refusal({
            code: "conflict",
            message: `${task.key} already has an open Noodle order (${existing.id}, ${existing.status}).`,
          });
        }

        let targetProjectId = input?.projectId ?? null;
        if (targetProjectId === null && tasksUiClient !== null) {
          const { projects } = await tasksUiClient.listProjects({});
          targetProjectId = projects.find((p) => p.id === task.projectId)?.linkedBbProjectId ?? null;
        }
        if (targetProjectId === null) {
          throw new Refusal({
            code: "invalid",
            message: "This task project is not linked to a bb project. Pick a repository or link one in Tasks.",
          });
        }

        // Clicking "Run with Noodle" is explicit permission, so promote backlog -> todo.
        if (task.status === "backlog") {
          try {
            await tasksClient.update(task.id, { status: "todo" });
          } catch (error) {
            ctx.log.warn(`promote ${task.key} to todo: ${message(error)}`);
          }
        }

        const extra = input?.instructions?.trim();
        try {
          const { runId, threadId, projectId } = await startSchedulerRun({
            repo: targetProjectId,
            taskFocus: {
              key: task.key,
              title: task.title,
              projectId: targetProjectId,
              instructions: extra ? extra : undefined,
            },
            parentThreadId: null,
          });
          if (tasksUiClient !== null) {
            try {
              await tasksUiClient.taskThreadsAttach({ taskId: task.id, threadId });
            } catch (error) {
              ctx.log.warn(`attach scheduler ${threadId} -> ${task.key}: ${message(error)}`);
            }
          }
          return { runId, threadId, taskKey: task.key, projectId };
        } catch (error) {
          if (error instanceof CliError) {
            throw new Refusal({
              code: error.code === "run_open" ? "conflict" : "invalid",
              message: error.hint ? `${error.message}. ${error.hint}` : error.message,
            });
          }
          throw error;
        }
      },

      async approve(orderId) {
        const order = requireOrderRefusal(orderId, "waiting");
        store.approve(order.id);
        await dispatch();
        return describeOrder(store.order(order.id)!);
      },

      async retry(orderId) {
        const order = requireOrderRefusal(orderId, "stopped");
        store.retry(order.id);
        await dispatch();
        return describeOrder(store.order(order.id)!);
      },

      async stop(orderId) {
        const order = requireOrderRefusal(orderId, "waiting", "active");
        await stopThreads(store.stop(order.id, "Stopped from Tasks UI."));
        await dispatch();
        return describeOrder(store.order(order.id)!);
      },
    });

    refreshUi = () => {
      noodleService.refresh("taskState");
      noodleService.refresh("badges");
      noodleService.refresh("reposConfig");
    };

    ctx.onSettingsChange(() => refreshUi());
    ctx.on("projects/changed", () => refreshUi());
    ctx.on("hosts/changed", () => refreshUi());

    ctx.inject([Tasks], (child) => {
      tasksClient = child.tasks;
      ctx.log.info("connected to tasks service");
      child.on("tasks/changed", () => refreshUi());
      refreshUi();
      return () => {
        tasksClient = null;
        refreshUi();
      };
    });

    ctx.inject([TasksUi], (child) => {
      tasksUiClient = child.tasksUi;
      ctx.log.info("connected to tasks/ui service");
      refreshUi();
      return () => {
        tasksUiClient = null;
        refreshUi();
      };
    });

    // CLI

    const describeCli = (order: Order) => ({
      ...order,
      stages: store.stages(order.id).map((s) => s.do),
      attempts: store.attempts(order.id).map(({ stage_index, kind, status, thread_id, report }) => ({
        stage_index,
        kind,
        status,
        thread_id,
        report,
      })),
    });

    function renderStatus(): string {
      const run = store.lastRun();
      const lines = [store.paused() ? "Paused: no new stages start." : `Running stages: ${store.runningCount()}`];
      if (run) {
        lines.push(
          `Last run ${run.id}: ${run.status}${run.task_ref ? ` [${run.task_ref}]` : ""}${run.thread_id ? ` ${run.thread_id}` : ""}${run.note ? ` (${run.note})` : ""}`,
        );
      }
      for (const order of store.orders(20)) {
        const d = describeCli(order);
        lines.push(
          "",
          `${order.id} [${order.status}]${order.ref ? ` ${order.ref}` : ""} ${order.title}`,
          `  ${d.stages.map((s, i) => (i === order.stage_index && order.status !== "done" ? `>${s}<` : s)).join(" -> ")}`,
        );
        if (order.pr) lines.push(`  ${order.pr}`);
        for (const a of d.attempts) {
          lines.push(`  ${a.kind === "diagnose" ? "diagnose" : d.stages[a.stage_index]} ${a.status} ${a.thread_id ?? "no thread"}`);
        }
        if (order.note) lines.push(`  ${order.note}`);
      }
      return lines.join("\n");
    }

    const orderArg = [{ name: "order", description: "Order id", required: true }] as const;

    ctx.cli.register(
      defineCli({
        name: "poteto-noodle",
        summary: "Turn a backlog into reviewed pull requests, one thread per stage",
        commands: {
          status: cliCommand({
            summary: "Show the last run, orders and their threads",
            positionals: [],
            options: { json: { type: "boolean", description: "Emit machine-readable JSON" } },
            run(input) {
              if (!input.options.json) return { exitCode: 0, stdout: renderStatus() };
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  paused: store.paused(),
                  tasksConnected: tasksClient !== null && tasksUiClient !== null,
                  lastRun: store.lastRun(),
                  orders: store.orders().map(describeCli),
                }),
              };
            },
          }),
          "run-once": cliCommand({
            summary: "Start one scheduler thread that chooses work",
            positionals: [],
            options: {
              repo: { type: "string", description: "Only this allowed repo: bb project id or name" },
              task: { type: "string", description: "Order exactly this task instead of reading the backlog" },
            },
            async run(input, context) {
              const { runId, threadId } = await startSchedulerRun({
                repo: input.options.repo,
                focus: input.options.task ?? null,
                parentThreadId: context.threadId ?? null,
              });
              return { exitCode: 0, stdout: `Run ${runId}: scheduler ${threadId}` };
            },
          }),
          submit: cliCommand({
            summary: "Submit one or more Noodle orders directly without spawning a scheduler thread",
            positionals: [],
            options: {
              order: { type: "string", description: "Order JSON string: either a single order object or { orders: [...] }" },
              file: { type: "string", description: "Path to a JSON file on the server containing an order object or { orders: [...] }" },
              repo: { type: "string", description: "Optional allowed repo (project id or name) used when an order omits projectId" },
              json: { type: "boolean", description: "Emit machine-readable JSON" },
            },
            async run(input, context) {
              let rawText = input.options.order;
              if (rawText === undefined && input.options.file !== undefined) {
                try {
                  rawText = await readFile(input.options.file, "utf8");
                } catch (error) {
                  throw new CliError(`could not read ${input.options.file}: ${message(error)}`, { code: "invalid_input" });
                }
              }
              if (rawText === undefined || rawText.trim() === "") {
                throw new CliError("pass --order {...} or --file <path>", {
                  code: "missing_input",
                  hint: "Provide a single order object or an orders array with title, rationale, projectId (or --repo), and stages ending in review.",
                });
              }
              let parsedJson: unknown;
              try {
                parsedJson = JSON.parse(rawText);
              } catch (error) {
                throw new CliError(`invalid JSON: ${message(error)}`, { code: "invalid_json" });
              }
              const { repos, names, taskTypes } = await resolveRepos(input.options.repo);
              const nameToProjectId = new Map<string, string>();
              for (const [id, name] of names.entries()) nameToProjectId.set(name, id);
              const rawList =
                parsedJson && typeof parsedJson === "object" && "orders" in parsedJson && Array.isArray((parsedJson as { orders: unknown }).orders)
                  ? (parsedJson as { orders: unknown[] }).orders
                  : [parsedJson];
              const normalized = rawList.map((item) => {
                if (!item || typeof item !== "object") return item;
                const obj = item as Record<string, unknown>;
                const rawRepo = typeof obj.projectId === "string" && obj.projectId.trim() ? obj.projectId.trim() : input.options.repo;
                const resolvedProjectId = rawRepo ? (nameToProjectId.get(rawRepo) ?? rawRepo) : (repos.length === 1 ? repos[0]!.projectId : rawRepo);
                return { ...obj, projectId: resolvedProjectId };
              });
              const validated = z.array(orderInputSchema).min(1).max(5).safeParse(normalized);
              if (!validated.success) {
                throw new CliError(validated.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "), {
                  code: "invalid_order",
                });
              }
              let submitted: { runId: string; orders: Order[] };
              try {
                submitted = store.submitDirect(
                  repos,
                  taskTypes,
                  validated.data,
                  ctx.settings.mode === "manual" ? "waiting" : "active",
                  context.threadId ?? null,
                );
              } catch (error) {
                throw new CliError(message(error), { code: "submit_failed" });
              }
              const refreshed = await postSubmitSync(submitted.orders, null);
              if (input.options.json) {
                return {
                  exitCode: 0,
                  stdout: JSON.stringify({ runId: submitted.runId, orders: refreshed.map(describeCli) }),
                };
              }
              return {
                exitCode: 0,
                stdout: `Run ${submitted.runId}: submitted ${refreshed.map((o) => `${o.id}${o.ref ? ` [${o.ref}]` : ""} (${o.status})`).join(", ")}`,
              };
            },
          }),
          approve: cliCommand({
            summary: "Start an order that waits for approval",
            positionals: orderArg,
            options: {},
            async run(input) {
              const order = requireOrder(input.positionals.order, "waiting");
              store.approve(order.id);
              await dispatch();
              return { exitCode: 0, stdout: `Approved ${order.id}` };
            },
          }),
          retry: cliCommand({
            summary: "Continue a stopped order with new agents",
            positionals: orderArg,
            options: {},
            async run(input) {
              const order = requireOrder(input.positionals.order, "stopped");
              store.retry(order.id);
              await dispatch();
              return { exitCode: 0, stdout: `Retrying ${order.id}` };
            },
          }),
          stop: cliCommand({
            summary: "Stop an order and its running thread",
            positionals: orderArg,
            options: {},
            async run(input) {
              const order = requireOrder(input.positionals.order, "waiting", "active");
              await stopThreads(store.stop(order.id, "Stopped with `bb poteto-noodle stop`."));
              await dispatch();
              return { exitCode: 0, stdout: `Stopped ${order.id}` };
            },
          }),
          pause: cliCommand({
            summary: "Start no new stages. Running ones finish",
            positionals: [],
            options: {},
            run() {
              store.setPaused(true);
              refreshUi();
              return { exitCode: 0, stdout: "Paused" };
            },
          }),
          resume: cliCommand({
            summary: "Start stages again",
            positionals: [],
            options: {},
            async run() {
              store.setPaused(false);
              await dispatch();
              return { exitCode: 0, stdout: "Resumed" };
            },
          }),
        },
      }),
    );
  },
});
