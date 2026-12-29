#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { forget } from './agy-invocation.mjs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, openSync, fstatSync, readFileSync, closeSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const admissionPath = '/api/v1/plugins/account-pool-balanced/http/native/agy';
const catalogMethods = new Set(['initialize', 'session/new', 'session/list', 'session/close', 'shutdown']);
const maxFrameLength = 32 * 1024 * 1024;

function readPrivateFile(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw Error('Use an absolute path for the private launcher profile or credential');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) || info.size > 16384) {
      throw Error('Launcher profile or credential must be a private file owned by the executor user');
    }
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function readConfig() {
  if (process.argv.length !== 3) throw Error('Usage: agy-pool-acp.mjs /absolute/path/to/private-profile.json');
  const profile = JSON.parse(readPrivateFile(process.argv[2]));
  const { OXI_AGY_NATIVE_REQUIRED: required, OXI_AGY_NATIVE_EXECUTOR: executorId,
    OXI_AGY_NATIVE_CATALOG_ONLY: catalogOnly, OXI_AGY_NATIVE_URL: url } = process.env;
  if (required !== '1' || !executorId || profile.executorId !== executorId || !['0', '1'].includes(catalogOnly)) {
    throw Error('Pooler did not admit this launcher profile for the requested host and project');
  }
  if (typeof profile.agy !== 'string' || !isAbsolute(profile.agy)) throw Error('Set the absolute path to the official agy CLI');
  if (profile.socket !== undefined && (typeof profile.socket !== 'string' || !isAbsolute(profile.socket))) {
    throw Error('Set an absolute path for the trusted local admission socket');
  }
  const endpoint = profile.socket ? null : new URL(url);
  if (endpoint && (endpoint.protocol !== 'https:' || endpoint.pathname !== admissionPath ||
      endpoint.search || endpoint.hash || endpoint.username || endpoint.password)) {
    throw Error('Pooler admission requires a trusted HTTPS endpoint or a private local forwarding socket');
  }
  const catalog = catalogOnly === '1';
  const token = catalog ? readPrivateFile(profile.catalogTokenFile).trim() : process.env.OXI_AGY_NATIVE_TOKEN;
  if (!token || /\s/.test(token)) throw Error('Pooler did not supply a scoped admission credential');
  return { ...profile, executorId, catalog, token, endpoint };
}

class AdmissionBlocked extends Error {}
class AdmissionTransportError extends Error {}

function admission(config, payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const headers = { authorization: `Bearer ${config.token}`, 'content-type': 'application/json',
      'content-length': Buffer.byteLength(body) };
    const receive = response => {
      let data = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        data += chunk;
        if (data.length > 16384) response.destroy(Error('Pooler admission reply too large'));
      });
      response.on('error', () => reject(new AdmissionTransportError('Pooler admission connection was interrupted')));
      response.on('end', () => {
        if (response.statusCode !== 200) {
          let code;
          try { code = JSON.parse(data).error; } catch {}
          if (code === 'native-lane-quarantined' || code === 'native-stop-unconfirmed') {
            reject(new AdmissionBlocked('OXI subscription quarantined. Check bb pool native status --json and reconnect the executor. Confirm the previous process group stopped before operator attestation.'));
            return;
          }
          if (code === 'native-registration-unverified') {
            reject(new AdmissionBlocked('OXI could not verify the launcher. Check the executor host connection, host plugin and private invocation journal.'));
            return;
          }
          reject(Error(`Pooler admission failed (HTTP ${response.statusCode})`));
          return;
        }
        try { resolve(JSON.parse(data)); }
        catch { reject(Error('Invalid Pooler admission response')); }
      });
    };
    const signal = AbortSignal.timeout(4000);
    const req = config.socket
      ? httpRequest({ socketPath: config.socket, path: admissionPath, method: 'POST', headers, signal }, receive)
      : httpsRequest(config.endpoint, { method: 'POST', headers, signal }, receive);
    req.on('error', () => reject(new AdmissionTransportError('Pooler admission connection failed')));
    req.end(body);
  });
}

async function* frames(stream) {
  let pending = '';
  stream.setEncoding('utf8');
  for await (const chunk of stream) {
    pending += chunk;
    let newline;
    while ((newline = pending.indexOf('\n')) >= 0) {
      if (newline > maxFrameLength) throw Error('ACP message exceeds the launcher limit');
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (line.trim()) yield JSON.parse(line);
    }
    if (pending.length > maxFrameLength) throw Error('ACP message exceeds the launcher limit');
  }
  if (pending.trim()) throw Error('Incomplete ACP message');
}

function send(stream, message) {
  stream.write(JSON.stringify(message) + '\n');
}

async function run(config) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('OXI_AGY_')));
  let child, exited, invocationId;
  let started = false;
  let unresolved = false;
  let leaseId;
  let pending;
  let shuttingDown;
  const stop = new AbortController();
  let tail = Promise.resolve();

  async function release(result) {
    if (!leaseId) return;
    const reply = await admission(config, { action: 'release', leaseId, ...result });
    if (reply.released !== true) throw Error('Pooler did not acknowledge the admission slot release');
    leaseId = undefined;
    unresolved = false;
  }

  function shutdown() {
    shuttingDown ??= (async () => {
      stop.abort();
      if (child?.connected) child.send({op:'stop'}, () => {});
      await tail.catch(() => {});
      if (exited) {
        const timer = new AbortController();
        try {
          if (!await Promise.race([exited, delay(4000, false, {signal:timer.signal})])) throw Error('Stop unconfirmed');
        } finally { timer.abort(); }
      }
      await release({ stopped: true });
      if (invocationId && !unresolved) forget(invocationId);
      process.stdin.destroy();
    })();
    return shuttingDown;
  }

  function fail() {
    process.exitCode = 1;
    process.stderr.write('Antigravity Pooler launcher stopped after a process or protocol error.\n');
    void shutdown().catch(reportShutdownFailure);
  }

  function startChild() {
    child = spawn(process.execPath, [fileURLToPath(new URL('./agy-supervisor.mjs', import.meta.url)),
      'watch', config.agy, config.executorId, config.catalog ? 'catalog' : 'task'],
      { env, detached: true, stdio: ['pipe', 'pipe', 'inherit', 'ipc'] });
    exited = once(child, 'exit').then(() => true, () => false);
    child.on('error', fail);
    child.on('close', () => { if (!stop.signal.aborted) fail(); });
    child.stdin.on('error', () => { if (!stop.signal.aborted) fail(); });
    void (async () => {
      for await (const message of frames(child.stdout)) {
        if (message?.id === pending?.id && !message?.method && pending) {
          pending.resolve(message);
        } else if (config.catalog && message?.method && Object.hasOwn(message, 'id')) {
          send(child.stdin, { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Catalog discovery cannot request client tools' } });
        } else {
          send(process.stdout, message);
        }
      }
    })().catch(fail);
  }

  async function runRequest(message) {
    stop.signal.throwIfAborted();
    const mcpServers = message.params?.mcpServers;
    if (config.catalog && (!catalogMethods.has(message.method) ||
        (mcpServers !== undefined && (!Array.isArray(mcpServers) || mcpServers.length !== 0)))) {
      send(process.stdout, { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Catalog discovery cannot run tasks' } });
      return;
    }
    const deadline = Date.now() + (config.catalog ? 30000 : 120000);
    const acquire = { action: 'acquire', executorId: config.executorId,
      sessionId: randomUUID(), kind: config.catalog ? 'catalog' : 'task' };
    if (!child) startChild();
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(3000)]);
    const ready = once(child, 'message', {signal});
    child.send({ op: 'prepare', sessionId: acquire.sessionId });
    const [prepared] = await ready;
    if (prepared.sessionId !== acquire.sessionId || !prepared.invocationId) throw Error('Supervisor registration failed');
    invocationId = acquire.invocationId = prepared.invocationId;
    unresolved = true;
    let lease;
    try { lease = await admission(config, acquire); }
    catch (error) {
      if (error instanceof AdmissionBlocked) unresolved = false;
      if (!(error instanceof AdmissionTransportError)) throw error;
      // Reuse the same session ID so a lost response cannot allocate a second slot.
      lease = await admission(config, acquire);
    }
    if (lease.supervised !== true || lease.binding || lease.unlock) throw Error('Unexpected native execution grant');
    if (typeof lease.leaseId !== 'string' || !lease.leaseId) throw Error('Invalid admission slot');
    leaseId = lease.leaseId;
    while (lease.state === 'queued') {
      if (Date.now() >= deadline) throw Error('Timed out waiting for a Pooler slot');
      await delay(1000, undefined, { signal: stop.signal });
      lease = await admission(config, { action: 'poll', leaseId });
    }
    if (lease.state !== 'active' || lease.leaseId !== leaseId || lease.supervised !== true || lease.binding || lease.unlock)
      throw Error('Pooler did not grant the registered active slot');
    stop.signal.throwIfAborted();
    if (!started) {
      started = true;
      child.send({op:'start'});
    }
    const result = Promise.withResolvers();
    pending = { id: message.id, resolve: result.resolve };
    send(child.stdin, message);
    let answer;
    try {
      while (!answer) {
        const timer = new AbortController();
        try {
          const signal = AbortSignal.any([stop.signal, timer.signal]);
          const remaining = config.catalog ? Math.min(4000, deadline - Date.now()) : 4000;
          if (remaining <= 0) throw Error('Timed out reading the Antigravity model catalog');
          answer = await Promise.race([result.promise, delay(remaining, undefined, { signal })]);
        } finally { timer.abort(); }
        if (!answer) {
          const current = await admission(config, { action: 'poll', leaseId });
          if (current.state !== 'active' || current.leaseId !== leaseId || current.supervised !== true ||
              current.hostId !== lease.hostId || current.accountId !== lease.accountId || current.binding || current.unlock)
            throw Error('Pooler ended Antigravity admission');
        }
      }
      await release({ completed: true });
      send(process.stdout, answer);
    } finally {
      pending = undefined;
    }
  }

  function reportShutdownFailure() {
    process.exitCode = 1;
    process.stderr.write('Antigravity Pooler launcher could not confirm slot cleanup.\n');
    process.stdin.destroy();
  }

  const onSignal = () => { void shutdown().catch(reportShutdownFailure); };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  process.stdout.on('error', onSignal);
  try {
    for await (const message of frames(process.stdin)) {
      if (message?.method && Object.hasOwn(message, 'id')) {
        tail = tail.then(async () => {
          try { await runRequest(message); }
          catch (error) {
            if (error instanceof AdmissionBlocked) {
              send(process.stdout, {jsonrpc:'2.0', id:message.id, error:{code:-32001, message:error.message}});
              process.stderr.write(error.message + '\n');
            }
            throw error;
          }
        });
        void tail.catch(() => { if (!stop.signal.aborted) fail(); });
      } else if (!config.catalog && message?.method === 'session/cancel') {
        if (child && pending) send(child.stdin, message);
        else void shutdown().catch(reportShutdownFailure);
      } else if (child && pending && !config.catalog && !message?.method) {
        // Responses to tool and permission requests belong to the current admitted turn.
        send(child.stdin, message);
      }
    }
  } finally {
    await shutdown();
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
  }
}

try {
  await run(readConfig());
} catch {
  process.exitCode = 1;
  process.stderr.write('Antigravity requires a valid private launcher profile and Pooler admission.\n');
}
