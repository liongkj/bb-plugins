import path from 'node:path';

export type TargetSdk = {
  threads: { get(args: { threadId: string; signal?: AbortSignal }): Promise<{ environmentId: string | null }> };
  environments: {
    get(args: { environmentId: string; signal?: AbortSignal }): Promise<{
      hostId: string;
      path: string | null;
      additionalPaths: { path: string }[];
    }>;
  };
  system: { config(args?: { signal?: AbortSignal }): Promise<{ primaryHostId: string | null }> };
};

export type TargetRequest = {
  threadId?: string;
  cwd?: string;
  path?: string;
  hostId?: string;
  signal?: AbortSignal;
};

export type Target = { hostId: string; path: string; root: string };

export class TargetResolutionError extends Error {
  constructor(message: string, readonly hint?: string) {
    super(message);
  }
}

function flavor(value: string): typeof path.posix {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') ? path.win32 : path.posix;
}

function isAbsolutePath(value: string): boolean {
  return flavor(value).isAbsolute(value);
}

export function containsPath(root: string, candidate: string): boolean {
  const p = flavor(root);
  const rel = p.relative(p.normalize(root), p.normalize(candidate));
  return rel === '' || (!rel.startsWith('..') && !p.isAbsolute(rel));
}

export async function resolveTarget(sdk: TargetSdk, request: TargetRequest): Promise<Target> {
  const environment = request.threadId ? await environmentOf(sdk, request.threadId, request.signal) : null;
  const base = request.cwd ?? environment?.path ?? undefined;
  let target: string;
  if (request.path && isAbsolutePath(request.path)) target = flavor(request.path).normalize(request.path);
  else if (base) target = flavor(base).resolve(base, request.path ?? '.');
  else {
    throw new TargetResolutionError(
      'no project path: this call has no working directory or thread environment',
      'Pass an absolute project path, for example `bb think doctor /path/to/project`.',
    );
  }

  const roots = [environment?.path, ...(environment?.additionalPaths.map((entry) => entry.path) ?? []), request.cwd]
    .filter((root): root is string => typeof root === 'string' && root.length > 0 && isAbsolutePath(root));
  const containing = roots.filter((root) => containsPath(root, target)).sort((a, b) => a.length - b.length);
  let root: string;
  if (containing.length > 0) root = containing[0]!;
  else if (roots.length === 0 && request.threadId) {
    throw new TargetResolutionError(
      'this thread has no environment directory, so there is no root to read inside',
      'Attach an environment with a directory to the thread, or run `bb think` with an explicit path outside a thread.',
    );
  } else if (roots.length === 0) root = target;
  else {
    throw new TargetResolutionError(
      `${target} is outside this thread's environment and working directory (${roots.join(', ')})`,
      'Run the command from inside the project directory, or from a thread whose environment contains it.',
    );
  }

  const hostId = request.hostId ?? environment?.hostId ?? (await sdk.system.config({ signal: request.signal })).primaryHostId;
  if (!hostId) {
    throw new TargetResolutionError('cannot tell which machine holds the project', 'Run from a bb thread, or pass --host <hostId>.');
  }
  return { hostId, path: target, root };
}

async function environmentOf(sdk: TargetSdk, threadId: string, signal: AbortSignal | undefined) {
  const thread = await sdk.threads.get({ threadId, signal });
  if (!thread.environmentId) return null;
  return sdk.environments.get({ environmentId: thread.environmentId, signal });
}
