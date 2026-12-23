// Measures one build box. Runs on the box's machine inside the bb.host worker,
// and only reads: git runs without optional locks, so it never rewrites the index.
import { execFile } from "node:child_process";
import { stat, statfs } from "node:fs/promises";
import { join } from "node:path";
import type { BoxMeasure } from "./boxes.ts";

const MAX_OUTPUT = 64 * 1024 ** 2;

function run(file: string, args: string[], cwd: string, partial = false): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { cwd, maxBuffer: MAX_OUTPUT, env: { ...process.env, LC_ALL: "C" } }, (error, stdout) => {
      // du exits 1 when a file vanishes while it reads, and still prints totals.
      if (error !== null && !(partial && stdout !== "")) reject(error);
      else resolve(stdout);
    });
  });
}
const git = (cwd: string, ...args: string[]) => run("git", ["--no-optional-locks", ...args], cwd);

async function diskUse(cwd: string, paths: string[]): Promise<Map<string, number>> {
  if (paths.length === 0) return new Map();
  const output = await run("du", ["-sk", "--", ...paths], cwd, true);
  return new Map(
    output
      .split("\n")
      .map((line) => /^(\d+)\t(.+)$/.exec(line))
      .filter((match) => match !== null)
      .map(([, kib, path]) => [path, Number(kib) * 1024]),
  );
}

const modifiedAt = (path: string) =>
  stat(path).then(
    ({ mtimeMs }) => mtimeMs,
    () => null,
  );

export async function measureBox(path: string): Promise<BoxMeasure> {
  const [ignored, status, unsaved, reflog, total, disk] = await Promise.all([
    git(path, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"),
    git(path, "status", "--porcelain", "-z", "--no-renames"),
    git(path, "rev-list", "--count", "HEAD", "--not", "--branches", "--remotes", "--tags"),
    git(path, "rev-parse", "--path-format=absolute", "--git-path", "logs/HEAD"),
    diskUse(path, ["."]),
    statfs(path),
  ]);
  const sizeBytes = total.get(".");
  if (sizeBytes === undefined) throw new Error(`du reported no total for ${path}`);
  const folders = ignored
    .split("\0")
    .filter((entry) => entry.endsWith("/"))
    .map((entry) => entry.slice(0, -1));
  const [sizes, times] = await Promise.all([
    diskUse(path, folders.map((folder) => `./${folder}`)),
    Promise.all([reflog.trim(), ...folders.map((folder) => join(path, folder))].map(modifiedAt)),
  ]);
  const artifacts = folders
    .map((folder) => ({ path: folder, sizeBytes: sizes.get(`./${folder}`) ?? 0 }))
    .sort((a, b) => b.sizeBytes - a.sizeBytes);
  const known = times.filter((time) => time !== null);
  return {
    sizeBytes,
    artifacts,
    artifactBytes: artifacts.reduce((sum, artifact) => sum + artifact.sizeBytes, 0),
    touchedAt: known.length === 0 ? null : Math.max(...known),
    changedFiles: status.split("\0").filter((entry) => entry !== "").length,
    unsavedCommits: Number(unsaved.trim()),
    disk: { freeBytes: disk.bavail * disk.bsize, totalBytes: disk.blocks * disk.bsize },
  };
}
