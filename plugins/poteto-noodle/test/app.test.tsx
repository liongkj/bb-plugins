// @vitest-environment jsdom
import { Hosts, Projects, Shell, Threads } from "@get-bb/plugin";
import { fakeService, makeHostResponse, makeThreadResponse, startPlugin } from "@get-bb/plugin/testing";
import { addedTo, loadPluginApp, renderSlot } from "@get-bb/plugin/testing/app";
import { cleanup as unmountAll, fireEvent } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import app from "../app.tsx";
import { Tasks, TasksUi, TasksView, type BbTask, type BbTaskProject } from "../contract.ts";
import server from "../server.ts";

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  unmountAll();
  await cleanup?.();
  cleanup = undefined;
});

function makeTask(overrides: Partial<BbTask> = {}): BbTask {
  return {
    id: "01TASK1",
    projectId: "01PROJ1",
    number: 1,
    key: "GUI-1",
    title: "Fix empty state",
    description: "Show helpful copy",
    status: "backlog",
    priority: "medium",
    dueDate: null,
    parentTaskId: null,
    position: 1024,
    createdAt: "2026-12-30T00:00:00.000Z",
    updatedAt: "2026-12-30T00:00:00.000Z",
    labelIds: [],
    ...overrides,
  };
}

function makeTrackerProject(overrides: Partial<BbTaskProject> = {}): BbTaskProject {
  return {
    id: "01PROJ1",
    name: "monitoringgui",
    prefix: "GUI",
    nextTaskNumber: 2,
    color: "#3b82f6",
    folderId: null,
    linkedBbProjectId: "proj_app",
    createdAt: "2026-12-30T00:00:00.000Z",
    ...overrides,
  };
}

function makeBaseServices(options: {
  task: BbTask;
  tracker?: BbTaskProject;
  attached?: Array<{ taskId: string; threadId: string }>;
}) {
  let threadNum = 0;
  const attached = options.attached ?? [];
  return [
    fakeService(Hosts, {
      list: async () => [makeHostResponse({ id: "host_a", name: "Fedora Box" })],
    } as never),
    fakeService(Projects, {
      list: async () => [
        {
          id: "proj_app",
          name: "monitoringgui",
          kind: "standard",
          gitRemoteUrl: null,
          createdAt: 0,
          updatedAt: 0,
          sources: [
            {
              id: "src_1",
              projectId: "proj_app",
              type: "local_path",
              hostId: "host_a",
              path: "/app",
              isDefault: true,
              createdAt: 0,
              updatedAt: 0,
            },
          ],
        },
        {
          id: "proj_cs",
          name: "monitoringconfiggui",
          kind: "standard",
          gitRemoteUrl: null,
          createdAt: 0,
          updatedAt: 0,
          sources: [
            {
              id: "src_2",
              projectId: "proj_cs",
              type: "local_path",
              hostId: "host_a",
              path: "/cs",
              isDefault: true,
              createdAt: 0,
              updatedAt: 0,
            },
          ],
        },
      ],
    } as never),
    fakeService(Threads, {
      spawn: async () => {
        threadNum += 1;
        return makeThreadResponse({ id: `thr_${threadNum}` });
      },
      get: async (threadId: string) =>
        makeThreadResponse({ id: threadId, environmentId: "env_1", status: "idle" }),
      send: async () => ({ ok: true, delivery: "sent", messageSequence: 1 }),
      stop: async () => ({ ok: true }),
    } as never),
    fakeService(Tasks, {
      get: async (id: string) => (id === options.task.id ? options.task : null),
      byKey: async (key: string) => (key === options.task.key ? options.task : null),
      list: async () => [options.task],
      create: async () => options.task,
      update: async (id: string, patch: { status?: BbTask["status"] }) => {
        if (id === options.task.id && patch.status) options.task.status = patch.status;
        return options.task;
      },
    }),
    fakeService(TasksUi, {
      listProjects: async () => ({ projects: [options.tracker ?? makeTrackerProject()] }),
      taskThreadsAttach: async (input: { taskId: string; threadId: string }) => {
        attached.push(input);
        return { threadId: input.threadId };
      },
    }),
  ];
}

it("launches Noodle directly from a task detail section and shows a row badge", async () => {
  const task = makeTask();
  const attached: Array<{ taskId: string; threadId: string }> = [];

  const started = await startPlugin(server, {
    settings: { repos: JSON.stringify([{ projectId: "proj_app" }]), trackers: "GUI" },
    services: makeBaseServices({ task, attached }),
  });
  cleanup = () => started.stop();

  const loaded = await loadPluginApp(app, { pluginId: "poteto-noodle" });
  const [detailEntry] = addedTo(loaded, TasksView, "detailSection");
  const [badgeEntry] = addedTo(loaded, TasksView, "rowBadge");
  expect(detailEntry).toBeTruthy();
  expect(badgeEntry).toBeTruthy();

  const detail = renderSlot(detailEntry!, { taskId: task.id }, { services: started.services });
  const runButton = await detail.findByRole("button", { name: /Run with Poteto Noodle/i });
  fireEvent.click(runButton);

  expect(await detail.findByText(/Scheduler is planning stages for GUI-1/i)).toBeTruthy();
  expect(task.status).toBe("todo");
  expect(attached).toEqual([{ taskId: task.id, threadId: "thr_1" }]);

  const badge = renderSlot(badgeEntry!, { taskId: task.id }, { services: started.services });
  expect(await badge.findByText("Noodle: planning")).toBeTruthy();
});

it("adds an unallowed linked project and runs via GUI button in task detail", async () => {
  const task = makeTask({ id: "01TASK2", projectId: "01PROJ2", key: "CS-1", title: "Meter replacement" });
  const tracker = makeTrackerProject({
    id: "01PROJ2",
    name: "config server",
    prefix: "CS",
    linkedBbProjectId: "proj_cs",
  });

  const started = await startPlugin(server, {
    settings: { repos: JSON.stringify([{ projectId: "proj_app" }]), trackers: "GUI" },
    services: makeBaseServices({ task, tracker }),
  });
  cleanup = () => started.stop();

  const loaded = await loadPluginApp(app, { pluginId: "poteto-noodle" });
  const [detailEntry] = addedTo(loaded, TasksView, "detailSection");
  const detail = renderSlot(detailEntry!, { taskId: task.id }, { services: started.services });

  const addAndRun = await detail.findByRole("button", { name: /Add & Run/i });
  fireEvent.click(addAndRun);

  expect(await detail.findByText(/Scheduler is planning stages for CS-1/i)).toBeTruthy();
  expect(task.status).toBe("todo");
});

it("adds and removes projects via the Allowed projects GUI settings section", async () => {
  const task = makeTask();
  const started = await startPlugin(server, {
    settings: { repos: "[]" },
    services: makeBaseServices({ task }),
  });
  cleanup = () => started.stop();

  const loaded = await loadPluginApp(app, { pluginId: "poteto-noodle" });
  const [settingsEntry] = addedTo(loaded, Shell, "settingsSection");
  expect(settingsEntry).toBeTruthy();

  const view = renderSlot(settingsEntry!, {}, { services: started.services });
  const addBtn = await view.findByRole("button", { name: /Add project/i });
  fireEvent.click(addBtn);

  expect(await view.findByText("proj_cs")).toBeTruthy();
  const removeBtn = await view.findByRole("button", { name: "Remove" });
  fireEvent.click(removeBtn);

  expect(await view.findByText(/No projects added yet/i)).toBeTruthy();
});
