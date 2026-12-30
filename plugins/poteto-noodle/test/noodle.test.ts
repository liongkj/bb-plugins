import { fileURLToPath } from "node:url";
import { Files, Hosts, Projects, Threads } from "@get-bb/plugin";
import {
  createFakeHost,
  fakeService,
  makeAgentConfigurationContext,
  makeHostResponse,
  makeThreadResponse,
  scanPublicSdkOnly,
  startPlugin,
} from "@get-bb/plugin/testing";
import { afterEach, describe, expect, it } from "vitest";
import { Noodle, Tasks, TasksUi, type BbTask, type BbTaskProject } from "../contract.ts";
import { parseRepos, parseSchedulable } from "../lib/repos.ts";
import server from "../server.ts";

const REPO = "proj_app";
const PR = "https://github.com/acme/app/pull/7";
const ENV = "env_1";

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

function makeTask(id: string, key: string, status: BbTask["status"], title = "Sample task"): BbTask {
  return {
    id,
    projectId: "01PROJ1",
    number: Number(key.split("-")[1] ?? 1),
    key,
    title,
    description: "",
    status,
    priority: "none",
    dueDate: null,
    parentTaskId: null,
    position: 1024,
    createdAt: "2026-12-30T00:00:00.000Z",
    updatedAt: "2026-12-30T00:00:00.000Z",
    labelIds: [],
  };
}

async function setup(options: {
  settings?: Record<string, string | number>;
  skill?: string;
  withTasks?: boolean;
  linkedTracker?: boolean;
} = {}) {
  let n = 0;
  let nextTaskNum = 2;
  const archived = new Set<string>();
  const spawns: Array<{ title: string; prompt: string; projectId: string; providerId: string; model: string; reasoningLevel: string; environment: unknown; parentThreadId?: string }> = [];
  const sends: Array<{ threadId: string; input: unknown }> = [];
  const stops: string[] = [];
  const tasksMap = new Map<string, BbTask>();
  const initialTask = makeTask("01TASK1", "GUI-1", "todo", "Initial backlog task");
  tasksMap.set(initialTask.id, initialTask);
  const attachedThreads: Array<{ taskId: string; threadId: string }> = [];
  const trackerProjects: BbTaskProject[] =
    options.linkedTracker === false
      ? []
      : [
          {
            id: "01PROJ1",
            name: "monitoringgui",
            prefix: "GUI",
            nextTaskNumber: 2,
            color: "#3b82f6",
            folderId: null,
            linkedBbProjectId: REPO,
            createdAt: "2026-12-30T00:00:00.000Z",
          },
        ];

  const host = createFakeHost({
    pluginId: "poteto-noodle",
    agentSkillIds: ["poteto-noodle", "poteto-noodle-schedule"],
  });

  const threadsFake = fakeService(Threads, {
    spawn: async (opts: { title: string; prompt: string; projectId: string; providerId: string; model: string; reasoningLevel: string; environment: unknown; parentThreadId?: string }) => {
      spawns.push(opts);
      n += 1;
      return makeThreadResponse({ id: `thr_${n}` });
    },
    get: async (threadId: string) =>
      makeThreadResponse({
        id: threadId,
        environmentId: ENV,
        status: "idle",
        archivedAt: archived.has(threadId) ? 1 : null,
      }),
    send: async (threadId: string, input: unknown) => {
      sends.push({ threadId, input });
      return { ok: true, delivery: "sent", messageSequence: 1 };
    },
    stop: async (threadId: string) => {
      stops.push(threadId);
      return { ok: true };
    },
  } as never);

  const hostsFake = fakeService(Hosts, { list: async () => [makeHostResponse({ id: "host_a", name: "Build Host" })] } as never);

  const projectsFake = fakeService(Projects, {
    list: async () => [
      {
        id: REPO,
        name: "app",
        kind: "standard",
        gitRemoteUrl: null,
        createdAt: 0,
        updatedAt: 0,
        sources: [
          {
            id: "src_1",
            projectId: REPO,
            type: "local_path",
            hostId: "host_a",
            path: "/app",
            isDefault: true,
            createdAt: 0,
            updatedAt: 0,
          },
        ],
      },
    ],
  } as never);

  const filesFake = fakeService(Files, {
    onHost: () => ({
      list: async () => ({ files: options.skill ? [{ name: "SKILL.md", path: "charts/SKILL.md" }] : [], truncated: false }),
      read: async () => ({ content: options.skill ?? "" }),
    }),
  } as never);

  const tasksFake = fakeService(Tasks, {
    get: async (id: string) => tasksMap.get(id) ?? null,
    byKey: async (key: string) => [...tasksMap.values()].find((t) => t.key === key) ?? null,
    list: async () => [...tasksMap.values()],
    create: async (input: { projectId: string; title: string; description?: string; status?: BbTask["status"] }) => {
      const num = nextTaskNum++;
      const created = makeTask(`01TASK${num}`, `GUI-${num}`, input.status ?? "backlog", input.title);
      created.description = input.description ?? "";
      tasksMap.set(created.id, created);
      return created;
    },
    update: async (id: string, patch: { status?: BbTask["status"]; title?: string; description?: string }) => {
      const t = tasksMap.get(id);
      if (!t) throw new Error(`No task ${id}`);
      if (patch.status !== undefined) t.status = patch.status;
      if (patch.title !== undefined) t.title = patch.title;
      if (patch.description !== undefined) t.description = patch.description;
      return t;
    },
  });

  const tasksUiFake = fakeService(TasksUi, {
    listProjects: async () => ({ projects: trackerProjects }),
    taskThreadsAttach: async (input: { taskId: string; threadId: string }) => {
      attachedThreads.push(input);
      return { threadId: input.threadId };
    },
  });

  const services =
    options.withTasks === false
      ? [threadsFake, hostsFake, projectsFake, filesFake]
      : [threadsFake, hostsFake, projectsFake, filesFake, tasksFake, tasksUiFake];

  const started = await startPlugin(server, {
    host,
    settings: { repos: JSON.stringify([{ projectId: REPO }]), trackers: "GUI", ...options.settings },
    services,
  });
  cleanup = () => started.stop();

  const cli = (...argv: string[]) => started.host.behavior.runCli(argv);
  const callTool = (name: string, input: Record<string, unknown>, threadId: string) =>
    started.host.behavior.callAgentTool(name, input, { threadId } as never);
  const status = async () => JSON.parse((await cli("status", "--json")).stdout);
  const noodle = started.service(Noodle);

  return {
    started,
    noodle,
    cli,
    callTool,
    status,
    spawns,
    sends,
    stops,
    tasksMap,
    attachedThreads,
    archived,
  };
}

describe("noodle bidirectional Tasks integration", () => {
  it("runs Tasks -> Noodle via runForTask, promotes backlog -> todo, syncs status and attaches threads", async () => {
    const h = await setup();
    const backlogTask = makeTask("01TASK99", "GUI-99", "backlog", "Add export button");
    h.tasksMap.set(backlogTask.id, backlogTask);

    const launched = await h.noodle.runForTask(backlogTask.id, { instructions: "Keep it compact" });
    expect(launched.taskKey).toBe("GUI-99");
    expect(launched.projectId).toBe(REPO);
    expect(backlogTask.status).toBe("todo");
    expect(h.attachedThreads).toContainEqual({ taskId: backlogTask.id, threadId: launched.threadId });
    expect(h.spawns[0]?.prompt).toContain("GUI-99");
    expect(h.spawns[0]?.prompt).toContain("Keep it compact");

    const planningBadges = await h.noodle.badges();
    expect(planningBadges[backlogTask.id]?.kind).toBe("planning");

    await h.callTool(
      "poteto_noodle_submit_orders",
      {
        orders: [
          {
            projectId: REPO,
            title: "Add export button",
            rationale: "Requested from task",
            stages: [
              { do: "execute", prompt: "Implement export button" },
              { do: "review", prompt: "Review PR" },
            ],
          },
        ],
      },
      launched.threadId,
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(backlogTask.status).toBe("in_progress");
    expect(h.attachedThreads.some((a) => a.taskId === backlogTask.id && a.threadId === "thr_2")).toBe(true);

    const state = await h.noodle.taskState(backlogTask.id);
    expect(state.orders).toHaveLength(1);
    expect(state.orders[0]?.ref).toBe("GUI-99");
    expect(state.orders[0]?.status).toBe("active");

    await h.callTool("poteto_noodle_finish_stage", { verdict: "pass", report: "Done", pr: PR }, "thr_2");
    await new Promise((r) => setTimeout(r, 20));
    await h.callTool("poteto_noodle_finish_stage", { verdict: "pass", report: "Looks good" }, "thr_3");
    await new Promise((r) => setTimeout(r, 20));
    expect(backlogTask.status).toBe("in_review");
    const doneBadges = await h.noodle.badges();
    expect(doneBadges[backlogTask.id]?.kind).toBe("done");
  });

  it("auto-creates a bb Task for ad-hoc `run-once --task` orders without a ref", async () => {
    const h = await setup();
    const res = await h.cli("run-once", "--repo", REPO, "--task", "Fix broken tooltip");
    expect(res.exitCode).toBe(0);

    const submit = await h.callTool(
      "poteto_noodle_submit_orders",
      {
        orders: [
          {
            projectId: REPO,
            title: "Fix broken tooltip",
            rationale: "User asked directly",
            stages: [
              { do: "execute", prompt: "Fix tooltip" },
              { do: "review", prompt: "Check PR" },
            ],
          },
        ],
      },
      "thr_1",
    );
    expect(JSON.stringify(submit)).toContain("GUI-2");

    await new Promise((r) => setTimeout(r, 20));
    const createdTask = [...h.tasksMap.values()].find((t) => t.key === "GUI-2");
    expect(createdTask).toBeTruthy();
    expect(createdTask?.title).toBe("Fix broken tooltip");
    expect(createdTask?.status).toBe("in_progress");

    const st = await h.status();
    expect(st.orders[0]?.ref).toBe("GUI-2");
    expect(h.attachedThreads.some((a) => a.taskId === createdTask!.id && a.threadId === "thr_2")).toBe(true);
  });

  it("supports approve, stop, and retry through the Noodle service", async () => {
    const h = await setup({ settings: { mode: "manual" } });
    await h.cli("run-once");
    await h.callTool(
      "poteto_noodle_submit_orders",
      {
        orders: [
          {
            projectId: REPO,
            ref: "GUI-1",
            title: "Initial backlog task",
            rationale: "Ready in todo",
            stages: [
              { do: "execute", prompt: "Do it" },
              { do: "review", prompt: "Review it" },
            ],
          },
        ],
      },
      "thr_1",
    );
    await new Promise((r) => setTimeout(r, 20));
    const orderId = (await h.status()).orders[0].id as string;
    expect((await h.noodle.taskState("01TASK1")).orders[0]?.status).toBe("waiting");

    await h.noodle.approve(orderId);
    expect((await h.noodle.taskState("01TASK1")).orders[0]?.status).toBe("active");
    expect(h.tasksMap.get("01TASK1")?.status).toBe("in_progress");

    await h.noodle.stop(orderId);
    expect((await h.noodle.taskState("01TASK1")).orders[0]?.status).toBe("stopped");
    expect(h.tasksMap.get("01TASK1")?.status).toBe("backlog");

    await h.noodle.retry(orderId);
    expect((await h.noodle.taskState("01TASK1")).orders[0]?.status).toBe("active");
    expect(h.tasksMap.get("01TASK1")?.status).toBe("in_progress");
  });

  it("keeps working even when Tasks plugin is absent", async () => {
    const h = await setup({ withTasks: false });
    const res = await h.cli("run-once", "--repo", REPO, "--task", "Standalone run");
    expect(res.exitCode).toBe(0);
    await h.callTool(
      "poteto_noodle_submit_orders",
      {
        orders: [
          {
            projectId: REPO,
            title: "Standalone run",
            rationale: "No Tasks installed",
            stages: [
              { do: "execute", prompt: "Do it" },
              { do: "review", prompt: "Review it" },
            ],
          },
        ],
      },
      "thr_1",
    );
    await new Promise((r) => setTimeout(r, 20));
    expect((await h.status()).orders[0]?.status).toBe("active");
  });

  it("adds, updates machine, and removes allowed projects via reposConfig/allowRepo/removeRepo", async () => {
    const h = await setup({ settings: { repos: "[]" } });
    const initial = await h.noodle.reposConfig();
    expect(initial.projects).toHaveLength(1);
    expect(initial.projects[0]?.allowed).toBe(false);
    expect(initial.projects[0]?.sources[0]?.hostName).toBe("Build Host");

    const added = await h.noodle.allowRepo({ projectId: REPO, hostId: "host_a" });
    expect(added.projects[0]?.allowed).toBe(true);
    expect(added.projects[0]?.selectedHostId).toBe("host_a");

    const updated = await h.noodle.allowRepo({ projectId: REPO, hostId: null });
    expect(updated.projects[0]?.allowed).toBe(true);
    expect(updated.projects[0]?.selectedHostId).toBeNull();

    const removed = await h.noodle.removeRepo(REPO);
    expect(removed.projects[0]?.allowed).toBe(false);
  });

  it("uses schedulerProvider/schedulerModel/schedulerEffort only for the scheduler thread", async () => {
    const h = await setup({
      settings: {
        provider: "claude-code",
        model: "claude-opus-5-6",
        workEffort: "medium",
        schedulerProvider: "acp-antigravity",
        schedulerModel: "gemini-4-neon",
        schedulerEffort: "high",
      },
    });
    const res = await h.cli("run-once", "--repo", REPO, "--task", "Check override");
    expect(res.exitCode).toBe(0);
    expect(h.spawns[0]).toMatchObject({
      providerId: "acp-antigravity",
      model: "gemini-4-neon",
      reasoningLevel: "high",
    });

    await h.callTool(
      "poteto_noodle_submit_orders",
      {
        orders: [
          {
            projectId: REPO,
            ref: "GUI-1",
            title: "Check override",
            rationale: "Test stage model stays claude-code",
            stages: [
              { do: "execute", prompt: "Do it" },
              { do: "review", prompt: "Review it" },
            ],
          },
        ],
      },
      "thr_1",
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(h.spawns[1]).toMatchObject({
      providerId: "claude-code",
      model: "claude-opus-5-6",
      reasoningLevel: "medium",
    });
  });

  it("submits orders directly via bb noodle submit without spawning a scheduler thread", async () => {
    const h = await setup();
    const order1 = JSON.stringify({
      projectId: "app",
      title: "Direct order one",
      rationale: "Planned in chat",
      stages: [
        { do: "execute", prompt: "Build feature one" },
        { do: "review", prompt: "Review feature one" },
      ],
    });
    const res1 = await h.started.host.behavior.runCli(["submit", "--order", order1, "--json"], { threadId: "thr_chat" } as never);
    expect(res1.stderr).toBe(""); expect(res1.exitCode).toBe(0);
    const body1 = JSON.parse(res1.stdout);
    expect(body1.orders).toHaveLength(1);
    expect(body1.orders[0].ref).toBe("GUI-2");

    await new Promise((r) => setTimeout(r, 20));
    // Only the execute stage spawned (no scheduler thread), parented to thr_chat
    expect(h.spawns).toHaveLength(1);
    expect(h.spawns[0]?.title).toContain("poteto-noodle execute:");
    expect(h.spawns[0]?.parentThreadId).toBe("thr_chat");

    // Second submit from the same parent thread works with no UNIQUE constraint error
    const order2 = JSON.stringify({
      projectId: REPO,
      ref: "GUI-1",
      title: "Direct order two",
      rationale: "Planned in same chat",
      stages: [
        { do: "execute", prompt: "Build feature two" },
        { do: "review", prompt: "Review feature two" },
      ],
    });
    const res2 = await h.started.host.behavior.runCli(["submit", "--order", order2, "--json"], { threadId: "thr_chat" } as never);
    expect(res2.exitCode).toBe(0);
  });
});

it("only noodle threads get noodle tools", async () => {
  const h = await setup();
  const resolve = (pluginMetadata: object) =>
    h.started.host.behavior.resolveAgentConfiguration(makeAgentConfigurationContext({ pluginMetadata } as never));
  expect(JSON.stringify(await resolve({}))).not.toMatch(/poteto_noodle_/);
  expect(JSON.stringify(await resolve({ role: "stage" }))).toMatch(/poteto_noodle_finish_stage/);
  expect(JSON.stringify(await resolve({ role: "scheduler" }))).toMatch(/poteto_noodle_submit_orders/);
});

it("parses repos and schedule frontmatter", () => {
  expect(parseRepos("")).toEqual([]);
  expect(() => parseRepos("[{\"projectId\":\"app\"}]")).toThrow();
  expect(parseSchedulable("---\nname: a\nschedule: \"When x\"\n---\n", REPO)).toEqual({
    name: "a",
    schedule: "When x",
    projectId: REPO,
  });
  expect(parseSchedulable("---\nname: a\n---\nschedule: no\n", REPO)).toBeNull();
});

it("uses only the public SDK", async () => {
  const scan = await scanPublicSdkOnly(fileURLToPath(new URL("..", import.meta.url)), { allow: [/^@get-bb\/plugin(\/.*)?$/, /^react$/, /^vitest(\/.*)?$/, /^@testing-library\/react$/] });
  expect(scan.violations).toEqual([]);
  expect(scan.privateDependencies).toEqual([]);
});
