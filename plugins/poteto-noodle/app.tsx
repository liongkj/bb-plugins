// Noodle UI:
// 1. Inside bb Tasks (`tasks/view`): task detail Noodle card (Add project, Run
//    with Noodle, live stage pipeline, threads, PR, Approve / Retry / Stop) and
//    compact row/board status badges.
// 2. Inside Noodle Settings (`shell.settingsSection`): GUI project & machine
//    picker so users never have to hand-edit the repos JSON.
import { useEffect, useState } from "react";
import { Navigate, Shell } from "@get-bb/plugin";
import { definePlugin, useMutation, useObserve, useService } from "@get-bb/plugin/app";
import { Icon, UrlLink } from "@get-bb/plugin/ui";
import {
  Noodle,
  TasksView,
  type AvailableProject,
  type OrderSummary,
  type TaskBadge,
} from "./contract.ts";

const BADGE_CLASSES: Record<TaskBadge["kind"], string> = {
  planning: "border-border bg-secondary text-foreground",
  active: "border-border bg-secondary text-foreground",
  waiting: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  stalled: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  done: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  stopped: "border-destructive/40 bg-destructive/10 text-destructive",
};

const ORDER_STATUS_LABEL: Record<OrderSummary["status"], string> = {
  waiting: "Waiting approval",
  active: "Active",
  done: "Ready for review",
  stopped: "Stopped",
};

const ORDER_STATUS_CLASSES: Record<OrderSummary["status"], string> = {
  waiting: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  active: "border-border bg-secondary text-foreground",
  done: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  stopped: "border-destructive/40 bg-destructive/10 text-destructive",
};

function NoodleTaskRowBadge({ taskId }: { taskId: string }) {
  const noodle = useService(Noodle);
  const badges = useObserve(noodle.badges());
  const badge = badges.data?.[taskId];
  if (!badge) return null;
  return (
    <span
      title={badge.label}
      className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[11px] font-medium leading-none ${BADGE_CLASSES[badge.kind]}`}
    >
      <Icon name="Workflow" className="size-3 shrink-0" />
      <span className="truncate">{badge.label}</span>
    </span>
  );
}

function AddProjectPicker({
  projects,
  busy,
  onAdd,
  onDone,
}: {
  projects: readonly AvailableProject[];
  busy: boolean;
  onAdd: (projectId: string, hostId: string | null) => Promise<void>;
  onDone?: () => void;
}) {
  const candidates = projects.filter((p) => !p.allowed && p.sources.length > 0);
  const [projectId, setProjectId] = useState<string>(candidates[0]?.projectId ?? "");
  const [hostId, setHostId] = useState<string>("");

  useEffect(() => {
    if (!candidates.some((p) => p.projectId === projectId)) {
      setProjectId(candidates[0]?.projectId ?? "");
      setHostId("");
    }
  }, [candidates.map((c) => c.projectId).join(",")]);

  const selected = candidates.find((p) => p.projectId === projectId) ?? null;

  if (candidates.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        {projects.some((p) => !p.allowed)
          ? "No remaining projects have a machine checkout yet."
          : "All bb projects are already added to Noodle."}
      </p>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <select
        aria-label="Project to add"
        value={projectId}
        onChange={(e) => {
          setProjectId(e.target.value);
          setHostId("");
        }}
        className="h-7 min-w-[160px] flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground"
      >
        {candidates.map((p) => (
          <option key={p.projectId} value={p.projectId}>
            {p.name}
          </option>
        ))}
      </select>
      {selected && selected.sources.length > 1 ? (
        <select
          aria-label="Machine for project"
          value={hostId}
          onChange={(e) => setHostId(e.target.value)}
          className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground"
        >
          <option value="">Default machine</option>
          {selected.sources.map((src) => (
            <option key={src.hostId} value={src.hostId}>
              {src.hostName}
              {src.isDefault ? " (default)" : ""}
            </option>
          ))}
        </select>
      ) : null}
      <button
        type="button"
        disabled={busy || !projectId}
        onClick={() => {
          if (!projectId || busy) return;
          void onAdd(projectId, hostId || null).then(() => onDone?.(), () => {});
        }}
        className="inline-flex h-7 items-center gap-1 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
      >
        <Icon name="Plus" className="size-3.5" />
        Add project
      </button>
    </div>
  );
}

function NoodleReposSettings() {
  const noodle = useService(Noodle);
  const config = useObserve(noodle.reposConfig());
  const allowRepo = useMutation(noodle.allowRepo);
  const removeRepo = useMutation(noodle.removeRepo);

  const projects = config.data?.projects ?? [];
  const allowed = projects.filter((p) => p.allowed);
  const busy = allowRepo.pending.length > 0 || removeRepo.pending.length > 0;
  const error = allowRepo.error ?? removeRepo.error ?? (config.status === "error" ? config.error : null);

  return (
    <div className="space-y-3 text-sm">
      {allowed.length === 0 ? (
        <div className="rounded-md border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
          No projects added yet. Pick a project below to let Noodle run on it.
        </div>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-md border border-border bg-card">
          {allowed.map((project) => (
            <li key={project.projectId} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium text-foreground">{project.name}</div>
                <div className="font-mono text-[11px] text-muted-foreground">{project.projectId}</div>
              </div>
              <div className="flex items-center gap-2">
                {project.sources.length > 0 ? (
                  <select
                    aria-label={`Machine for ${project.name}`}
                    disabled={busy}
                    value={project.selectedHostId ?? ""}
                    onChange={(e) => {
                      const nextHost = e.target.value || null;
                      void allowRepo.run({ projectId: project.projectId, hostId: nextHost }).catch(() => {});
                    }}
                    className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground"
                  >
                    <option value="">Default machine</option>
                    {project.sources.map((src) => (
                      <option key={src.hostId} value={src.hostId}>
                        {src.hostName}
                        {src.isDefault ? " (default)" : ""}
                      </option>
                    ))}
                  </select>
                ) : null}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void removeRepo.run(project.projectId).catch(() => {})}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 text-xs text-muted-foreground hover:bg-muted hover:text-destructive disabled:opacity-50"
                >
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      <div className="rounded-md border border-border bg-background/60 p-2.5">
        <div className="mb-1.5 text-xs font-medium text-muted-foreground">Add a project</div>
        <AddProjectPicker
          projects={projects}
          busy={busy}
          onAdd={async (projectId, hostId) => {
            await allowRepo.run({ projectId, hostId });
          }}
        />
      </div>

      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error.message}
        </p>
      ) : null}
    </div>
  );
}

function OrderCard({
  order,
  busy,
  onApprove,
  onRetry,
  onStop,
  onOpenThread,
}: {
  order: OrderSummary;
  busy: boolean;
  onApprove: () => void;
  onRetry: () => void;
  onStop: () => void;
  onOpenThread: (threadId: string) => void;
}) {
  return (
    <div className="rounded-md border border-border bg-background/60 p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="font-mono text-xs text-muted-foreground">{order.id}</span>
          <span
            className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none ${ORDER_STATUS_CLASSES[order.status]}`}
          >
            {ORDER_STATUS_LABEL[order.status]}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {order.status === "waiting" ? (
            <button
              type="button"
              disabled={busy}
              onClick={onApprove}
              className="inline-flex h-7 items-center gap-1 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
            >
              Approve
            </button>
          ) : null}
          {order.status === "stopped" ? (
            <button
              type="button"
              disabled={busy}
              onClick={onRetry}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
            >
              Retry
            </button>
          ) : null}
          {order.status === "waiting" || order.status === "active" ? (
            <button
              type="button"
              disabled={busy}
              onClick={onStop}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-destructive/40 px-2.5 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
            >
              Stop
            </button>
          ) : null}
        </div>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
        {order.stages.map((stageName, idx) => {
          const isCurrent = order.status !== "done" && idx === order.stageIndex;
          const isPassed = order.status === "done" || idx < order.stageIndex;
          return (
            <span key={`${stageName}-${idx}`} className="inline-flex items-center gap-1">
              {idx > 0 ? <span className="text-muted-foreground">→</span> : null}
              <span
                className={
                  isCurrent
                    ? "rounded border border-foreground/30 bg-secondary px-1.5 py-0.5 font-medium text-foreground"
                    : isPassed
                      ? "rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-emerald-700 dark:text-emerald-300"
                      : "rounded border border-border px-1.5 py-0.5 text-muted-foreground"
                }
              >
                {stageName}
              </span>
            </span>
          );
        })}
      </div>

      {order.pr ? (
        <div className="mt-2 text-xs">
          <UrlLink href={order.pr}>{order.pr}</UrlLink>
        </div>
      ) : null}

      {order.attempts.length > 0 ? (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {order.attempts.map((a) =>
            a.threadId ? (
              <button
                key={a.id}
                type="button"
                onClick={() => onOpenThread(a.threadId!)}
                className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-0.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <span className="font-medium text-foreground">{a.stageName}</span>
                <span>·</span>
                <span>{a.status}</span>
                <span className="font-mono text-[11px]">{a.threadId}</span>
              </button>
            ) : (
              <span
                key={a.id}
                className="inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-xs text-muted-foreground"
              >
                <span>{a.stageName}</span>
                <span>·</span>
                <span>{a.status}</span>
              </span>
            ),
          )}
        </div>
      ) : null}

      {order.note ? (
        <p className="mt-2 whitespace-pre-wrap rounded border border-border bg-muted/40 p-2 text-xs text-muted-foreground">
          {order.note}
        </p>
      ) : null}
    </div>
  );
}

function NoodleTaskDetailSection({ taskId }: { taskId: string }) {
  const noodle = useService(Noodle);
  const navigate = useService(Navigate);
  const state = useObserve(noodle.taskState(taskId));
  const reposConfig = useObserve(noodle.reposConfig());
  const runForTask = useMutation(noodle.runForTask);
  const allowRepo = useMutation(noodle.allowRepo);
  const approve = useMutation(noodle.approve);
  const retry = useMutation(noodle.retry);
  const stop = useMutation(noodle.stop);

  const [showOptions, setShowOptions] = useState(false);
  const [showAddProject, setShowAddProject] = useState(false);
  const [instructions, setInstructions] = useState("");
  const [selectedRepo, setSelectedRepo] = useState<string>("");
  const [linkedHostId, setLinkedHostId] = useState<string>("");

  const data = state.data;
  const allProjects = reposConfig.data?.projects ?? [];

  useEffect(() => {
    if (!data) return;
    if (data.linkedProjectAllowed && data.linkedProjectId) {
      setSelectedRepo(data.linkedProjectId);
    } else if (data.allowedRepos.length > 0 && !data.allowedRepos.some((r) => r.projectId === selectedRepo)) {
      setSelectedRepo(data.allowedRepos[0]!.projectId);
    }
  }, [data?.linkedProjectId, data?.linkedProjectAllowed, data?.allowedRepos.map((r) => r.projectId).join(",")]);

  if (!data || data.taskKey === null) return null;

  const isPlanningThisTask = data.openRun !== null && data.openRun.taskRef === data.taskKey;
  const isOtherRunOpen = data.openRun !== null && data.openRun.taskRef !== data.taskKey;
  const hasOpenOrder = data.orders.some((o) => o.status === "waiting" || o.status === "active");
  const canLaunch = !isPlanningThisTask && !isOtherRunOpen && !hasOpenOrder && selectedRepo !== "";
  const busy =
    runForTask.pending.length > 0 ||
    allowRepo.pending.length > 0 ||
    approve.pending.length > 0 ||
    retry.pending.length > 0 ||
    stop.pending.length > 0;
  const error = runForTask.error ?? allowRepo.error ?? approve.error ?? retry.error ?? stop.error;

  const handleLaunch = (projectOverride?: string) => {
    const targetProject = projectOverride ?? selectedRepo;
    if (!targetProject || isPlanningThisTask || isOtherRunOpen || hasOpenOrder || busy) return;
    const trimmed = instructions.trim();
    runForTask
      .run(taskId, {
        projectId: targetProject,
        ...(trimmed ? { instructions: trimmed } : {}),
      })
      .then(
        () => {
          setInstructions("");
          setShowOptions(false);
        },
        () => {},
      );
  };

  const handleAllowLinked = async (andRun: boolean) => {
    if (!data.linkedProjectId || busy) return;
    try {
      await allowRepo.run({
        projectId: data.linkedProjectId,
        hostId: linkedHostId || null,
      });
      setSelectedRepo(data.linkedProjectId);
      if (andRun && !isPlanningThisTask && !isOtherRunOpen && !hasOpenOrder) {
        const trimmed = instructions.trim();
        await runForTask.run(taskId, {
          projectId: data.linkedProjectId,
          ...(trimmed ? { instructions: trimmed } : {}),
        });
        setInstructions("");
        setShowOptions(false);
      }
    } catch {
      // Errors surface via useMutation.error
    }
  };

  return (
    <section aria-label="Poteto Noodle" className="mt-6 rounded-lg border border-border bg-card p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Icon name="Workflow" className="size-4 text-muted-foreground" />
          <h3 className="text-sm font-medium text-foreground">Poteto Noodle</h3>
          {data.paused ? (
            <span className="rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
              Paused
            </span>
          ) : null}
        </div>
        {!hasOpenOrder && !isPlanningThisTask ? (
          <div className="flex items-center gap-1.5">
            {data.allowedRepos.length > 0 ? (
              <button
                type="button"
                onClick={() => setShowOptions((v) => !v)}
                className="inline-flex h-7 items-center rounded-md border border-border bg-background px-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                {showOptions ? "Hide options" : "Options"}
              </button>
            ) : null}
            <button
              type="button"
              disabled={!canLaunch || busy}
              onClick={() => handleLaunch()}
              className="inline-flex h-7 items-center gap-1.5 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
            >
              <Icon name="Play" className="size-3.5" />
              {runForTask.pending.length > 0 ? "Starting…" : "Run with Poteto Noodle"}
            </button>
          </div>
        ) : null}
      </div>

      {/* Inline GUI to add the task's linked project with one click */}
      {data.linkedProjectId && !data.linkedProjectAllowed ? (
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background/60 px-2.5 py-2 text-xs">
          <span className="text-muted-foreground">
            Project <span className="font-medium text-foreground">{data.linkedProjectName ?? data.linkedProjectId}</span> is not added to Noodle yet.
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {data.linkedProjectSources.length > 1 ? (
              <select
                aria-label="Machine for linked project"
                value={linkedHostId}
                onChange={(e) => setLinkedHostId(e.target.value)}
                className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground"
              >
                <option value="">Default machine</option>
                {data.linkedProjectSources.map((src) => (
                  <option key={src.hostId} value={src.hostId}>
                    {src.hostName}
                    {src.isDefault ? " (default)" : ""}
                  </option>
                ))}
              </select>
            ) : null}
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleAllowLinked(false)}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
            >
              <Icon name="Plus" className="size-3.5" />
              Add {data.linkedProjectName ?? "project"}
            </button>
            {!hasOpenOrder && !isPlanningThisTask && !isOtherRunOpen ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleAllowLinked(true)}
                className="inline-flex h-7 items-center gap-1 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
              >
                <Icon name="Play" className="size-3.5" />
                Add &amp; Run
              </button>
            ) : null}
          </div>
        </div>
      ) : data.allowedRepos.length === 0 ? (
        <div className="mt-2.5 space-y-2 rounded-md border border-border bg-background/60 p-2.5">
          <div className="text-xs text-muted-foreground">Add a project to run Noodle on this task:</div>
          <AddProjectPicker
            projects={allProjects}
            busy={busy}
            onAdd={async (projectId, hostId) => {
              await allowRepo.run({ projectId, hostId });
              setSelectedRepo(projectId);
            }}
          />
        </div>
      ) : null}

      {showOptions && !hasOpenOrder && !isPlanningThisTask && data.allowedRepos.length > 0 ? (
        <div className="mt-3 space-y-2.5 rounded-md border border-border bg-background/60 p-2.5">
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor={`noodle-repo-${taskId}`} className="text-xs text-muted-foreground">
                Repository
              </label>
              <button
                type="button"
                onClick={() => setShowAddProject((v) => !v)}
                className="inline-flex items-center gap-1 text-xs text-foreground underline underline-offset-2 hover:opacity-80"
              >
                {showAddProject ? "Close" : "+ Add project"}
              </button>
            </div>
            <select
              id={`noodle-repo-${taskId}`}
              value={selectedRepo}
              onChange={(e) => setSelectedRepo(e.target.value)}
              className="block w-full rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
            >
              {data.allowedRepos.map((repo) => (
                <option key={repo.projectId} value={repo.projectId}>
                  {repo.name} ({repo.projectId})
                </option>
              ))}
            </select>
          </div>
          {showAddProject ? (
            <div className="rounded border border-border bg-card p-2">
              <AddProjectPicker
                projects={allProjects}
                busy={busy}
                onAdd={async (projectId, hostId) => {
                  await allowRepo.run({ projectId, hostId });
                  setSelectedRepo(projectId);
                }}
                onDone={() => setShowAddProject(false)}
              />
            </div>
          ) : null}
          <label className="block text-xs text-muted-foreground">
            Extra instructions (optional)
            <textarea
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              rows={2}
              placeholder="Optional guidance for the Noodle scheduler and stages…"
              className="mt-1 block w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            />
          </label>
        </div>
      ) : null}

      {isPlanningThisTask && data.openRun ? (
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-2 text-xs">
          <span className="text-foreground">Scheduler is planning stages for {data.taskKey}…</span>
          {data.openRun.threadId ? (
            <button
              type="button"
              onClick={() => navigate.toThread(data.openRun!.threadId!)}
              className="font-mono text-xs text-foreground underline underline-offset-2 hover:opacity-80"
            >
              Open scheduler ({data.openRun.threadId})
            </button>
          ) : null}
        </div>
      ) : null}

      {isOtherRunOpen && data.openRun ? (
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground">
          <span>
            Another Noodle scheduler run ({data.openRun.id}
            {data.openRun.taskRef ? ` for ${data.openRun.taskRef}` : ""}) is currently running.
          </span>
          {data.openRun.threadId ? (
            <button
              type="button"
              onClick={() => navigate.toThread(data.openRun!.threadId!)}
              className="font-mono text-xs text-foreground underline underline-offset-2 hover:opacity-80"
            >
              {data.openRun.threadId}
            </button>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="mt-2.5 text-xs text-destructive">
          {error.message}
        </p>
      ) : null}

      {data.orders.length > 0 ? (
        <div className="mt-3 space-y-2">
          {data.orders.map((order) => (
            <OrderCard
              key={order.id}
              order={order}
              busy={busy}
              onApprove={() => void approve.run(order.id).catch(() => {})}
              onRetry={() => void retry.run(order.id).catch(() => {})}
              onStop={() => void stop.run(order.id).catch(() => {})}
              onOpenThread={(threadId) => navigate.toThread(threadId)}
            />
          ))}
        </div>
      ) : null}
    </section>
  );
}

export default definePlugin({
  inject: [Noodle, Navigate, Shell],
  optional: [TasksView],
  apply(ctx) {
    ctx.shell.settingsSection.add({
      id: "repositories",
      title: "Allowed projects",
      description: "Choose which bb projects Noodle may target and which machine each runs on.",
      component: NoodleReposSettings,
    });
    ctx.inject([TasksView], (child) => {
      child.tasksView.detailSection.add({
        id: "poteto-noodle-task-control",
        component: NoodleTaskDetailSection,
      });
      child.tasksView.rowBadge.add({
        id: "poteto-noodle-task-badge",
        component: NoodleTaskRowBadge,
      });
    });
  },
});
