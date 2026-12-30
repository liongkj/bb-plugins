import { z } from "zod";

const repoSchema = z
  .object({ projectId: z.string().startsWith("proj_"), hostId: z.string().startsWith("host_").optional() })
  .strict();
const reposSchema = z.array(repoSchema);

/** A bb project that orders may target, and the machine its work runs on. */
export type Repo = z.infer<typeof repoSchema>;

export function parseRepos(text: string): Repo[] {
  return text.trim() === "" ? [] : reposSchema.parse(JSON.parse(text));
}

export const reposSettingSchema = z.string().refine(
  (text) => {
    try {
      parseRepos(text);
      return true;
    } catch {
      return false;
    }
  },
  { message: 'Use a JSON list such as [{"projectId":"proj_abc","hostId":"host_abc"}].' },
);

/** Something a stage can do. `projectId` is null for the ones every repo has. */
export interface TaskType {
  name: string;
  schedule: string;
  projectId: string | null;
}

export const EXECUTE = "execute";
export const REVIEW = "review";

export const BUILT_IN_TASK_TYPES: TaskType[] = [
  { name: EXECUTE, schedule: "When a backlog item needs a code change. Ends with a draft pull request.", projectId: null },
  { name: REVIEW, schedule: "Last stage of every order. A new agent checks the pull request.", projectId: null },
];

/** Reads `name` and `schedule` from a SKILL.md. Null when the skill is not schedulable. */
export function parseSchedulable(markdown: string, projectId: string): TaskType | null {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)?.[1];
  if (front === undefined) return null;
  const field = (key: string) =>
    new RegExp(`^${key}:[ \\t]*(.+)$`, "m").exec(front)?.[1]?.trim().replace(/^(["'])(.*)\1$/, "$2");
  const name = field("name");
  const schedule = field("schedule");
  return name && schedule ? { name, schedule, projectId } : null;
}
