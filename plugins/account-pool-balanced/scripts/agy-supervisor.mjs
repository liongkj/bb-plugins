// A detached parent is the sole writer of exit receipts. It holds no admission
// credentials, never retries a prompt and never starts a second agent.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { identity, record } from './agy-invocation.mjs';

const [mode, agy, executorId, kind] = process.argv.slice(2);
if (mode === 'gate') {
  // Block before exec. The registered PID, start identity and process group
  // survive execve. No model client is started while the request is queued.
  const control = createReadStream(null, { fd: 3 });
  for await (const chunk of control) {
    if (chunk.length !== 1 || chunk[0] !== 1) process.exit(1);
    const args = [agy, 'acp', '--sandbox'];
    if (kind === 'catalog') args.push('--include-default-customizations=false');
    process.execve(agy, args, process.env);
  }
} else if (mode === 'watch' && process.send) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'gate', agy, executorId, kind],
    { detached: true, stdio: [0, 1, 2, 'pipe'] });
  const control = child.stdio[3];
  control.on('error', () => {});
  let entry, started = false, exited = false;
  const stop = () => {
    if (exited) return;
    control.destroy();
    child.kill('SIGTERM');
    setTimeout(() => { if (!exited) child.kill('SIGKILL'); }, 2000).unref();
  };
  child.on('exit', (code, signal) => {
    exited = true;
    if (entry && (Number.isInteger(code) || signal)) record({ ...entry, phase: 'reaped' });
    if (process.connected) process.disconnect();
  });
  const owner = identity(child.pid);
  const invocationId = randomUUID();
  process.on('message', message => {
    if (exited) return;
    if (message.op === 'prepare') {
      entry = { invocationId, sessionId: message.sessionId, executorId, kind, owner, phase: 'running' };
      record(entry);
      if (process.connected) process.send({ invocationId, sessionId: entry.sessionId }, () => {});
    } else if (message.op === 'start' && entry && !started) {
      started = true;
      control.end(Buffer.from([1]));
    } else if (message.op === 'stop') stop();
  });
  // A lost wrapper closes the ACP input. Never kill a surviving busy agent
  // on disconnect. An unstarted gate can safely exit on control pipe EOF.
  process.on('disconnect', () => { if (!started) control.destroy(); });
} else {
  throw Error('Supervisor needs launcher IPC');
}
