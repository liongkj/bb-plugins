// Shared by the executor-side supervisor and BB's trusted host RPC.
// Neither the journal root nor a PID to probe comes from an HTTP caller.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

function system(file, args) {
  return execFileSync(file, args, { encoding: 'utf8', timeout: 600, env: { LC_ALL: 'C' } }).trim();
}

function boot() {
  const id = process.platform === 'darwin'
    ? system('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'])
    : readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  if (!/^[a-f0-9-]{36}$/i.test(id)) throw Error('No host boot identity');
  return id.toLowerCase();
}

export function identity(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw Error('Invalid group leader');
  let group, start;
  if (process.platform === 'darwin') {
    const row = system('/bin/ps', ['-p', String(pid), '-o', 'pgid=', '-o', 'lstart=']);
    [group, start] = row.split(/^([0-9]+)\s+/).slice(1);
  } else if (process.platform === 'linux') {
    const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
    const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
    group = fields[2];
    start = fields[19];
  }
  if (Number(group) !== pid || !start) throw Error('No isolated process group');
  return { pid, pgid: pid, start, boot: boot() };
}

function location(invocationId) {
  if (!/^[a-f0-9-]{36}$/.test(invocationId)) throw Error('Invalid invocation');
  const dir = join(homedir(), '.local', 'state', 'oxi-agy');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw Error('Unsafe invocation directory');
  return join(dir, invocationId);
}

export function record(entry) {
  const path = location(entry.invocationId);
  const tmp = path + '.' + randomUUID();
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeFileSync(fd, JSON.stringify(entry));
    fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(tmp, path);
}

export function forget(invocationId) { unlinkSync(location(invocationId)); }

function absent(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}

export function inspectInvocation(query) {
  const fd = openSync(location(query.invocationId), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let entry;
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) || info.size > 2048) throw Error('Unsafe invocation');
    entry = JSON.parse(readFileSync(fd, 'utf8'));
  } finally { closeSync(fd); }
  for (const key of ['invocationId','sessionId','executorId','kind']) {
    if (entry[key] !== query[key]) throw Error('Invocation changed');
  }
  const owner = entry.owner;
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 1 || owner.pid !== owner.pgid ||
      owner.boot !== boot()) throw Error('Ambiguous invocation');
  if (entry.phase === 'running') {
    const current = identity(owner.pid);
    if (current.start !== owner.start || current.boot !== owner.boot) throw Error('Process changed');
  } else if (entry.phase !== 'reaped' || !absent(owner.pid) || !absent(-owner.pgid)) {
    // Even after waitpid, descendants or a reused PID/group forbid recovery.
    throw Error('Stop unconfirmed');
  }
  return { ...query, phase: entry.phase, owner };
}
