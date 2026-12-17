#!/usr/bin/env node
/*
 * TASK-84 bounded workload.
 *
 * The HTTP request intentionally burns a small, fixed amount of CPU. During the
 * fault phase the harness adds CPU burner processes inside the same container
 * cgroup, so request latency/throughput respond to real scheduler contention
 * under the container's cgroup quota. The fault itself is not reported by this
 * process; the harness owns that ground truth.
 */
import http from 'node:http';
import os from 'node:os';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

const PORT = Number(process.env.PORT || 18084);
const WORK_MS = Number(process.env.TASK84_WORK_MS || 35);
const TARGET_ENTITY = process.env.TASK84_TARGET_ENTITY || 'container:task84-workload';
const startedAt = new Date().toISOString();
let requests = 0;
let cpuWork = 0;
const fault = {
  active: false,
  id: null,
  startedAt: null,
  plannedEndAt: null,
  stoppedAt: null,
  workers: 0,
  children: [],
};

function burn(ms) {
  const deadline = process.hrtime.bigint() + BigInt(Math.max(1, Math.floor(ms * 1e6)));
  let iterations = 0;
  while (process.hrtime.bigint() < deadline) {
    cpuWork = (cpuWork + Math.imul(iterations, 2654435761)) >>> 0;
    iterations += 1;
  }
  return iterations;
}

function metadata() {
  return {
    service: 'task84-workload',
    pid: process.pid,
    startedAt,
    requests,
    cpuWork,
    cpuCount: os.cpus().length,
    cgroup: readCgroup(),
    fault: faultView(),
  };
}

function faultView() {
  return {
    active: fault.active,
    id: fault.id,
    startedAt: fault.startedAt,
    plannedEndAt: fault.plannedEndAt,
    stoppedAt: fault.stoppedAt,
    workers: fault.workers,
    pids: fault.children.map((child) => child.pid).filter(Boolean),
  };
}

function readFile(path) {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return null;
  }
}

function readCgroup() {
  const stat = readFile('/sys/fs/cgroup/cpu.stat');
  const max = readFile('/sys/fs/cgroup/cpu.max');
  return {
    cpuStat: stat,
    cpuMax: max,
    path: readFile('/proc/self/cgroup'),
  };
}

// The fault phase creates burners *inside this container's cgroup* by exec'ing
// this file with `--burner`; the bounded HTTP workload stays on port 18084.
// A burner loops for the requested duration and exits, so it cannot outlive the
// fault on its own. The harness still waits for it and records its exit.
if (process.argv.includes('--burner')) {
  const durationMs = Number(process.env.TASK84_BURNER_MS || 120000);
  const deadline = Date.now() + durationMs;
  while (Date.now() < deadline) burn(10);
  process.exit(0);
}

function startFault(workers, durationMs) {
  if (fault.active) return { code: 409, body: { error: 'FAULT_ALREADY_ACTIVE', fault: faultView() } };
  if (!Number.isInteger(workers) || workers < 1 || workers > 8) {
    return { code: 400, body: { error: 'FAULT_WORKERS_INVALID', min: 1, max: 8 } };
  }
  if (!Number.isInteger(durationMs) || durationMs < 1000 || durationMs > 60000) {
    return { code: 400, body: { error: 'FAULT_DURATION_INVALID', min: 1000, max: 60000 } };
  }
  const now = Date.now();
  fault.active = true;
  fault.id = randomUUID();
  fault.startedAt = new Date(now).toISOString();
  fault.plannedEndAt = new Date(now + durationMs).toISOString();
  fault.stoppedAt = null;
  fault.workers = workers;
  fault.children = [];
  for (let index = 0; index < workers; index += 1) {
    const child = spawn(process.execPath, [process.argv[1], '--burner'], {
      env: { ...process.env, TASK84_BURNER_MS: String(durationMs) },
      stdio: 'ignore',
    });
    fault.children.push(child);
  }
  return {
    code: 200,
    body: {
      injectedFaultKind: 'CPU_CONTENTION_WITH_CGROUP_QUOTA',
      targetEntity: TARGET_ENTITY,
      startedAt: fault.startedAt,
      plannedEndAt: fault.plannedEndAt,
      workers,
      faultId: fault.id,
    },
  };
}

async function stopFault() {
  if (!fault.active && fault.children.length === 0) {
    return {
      code: 200,
      body: { active: false, stoppedAt: fault.stoppedAt, targetEntity: TARGET_ENTITY },
    };
  }
  const children = [...fault.children];
  for (const child of children) child.kill('SIGTERM');
  await Promise.race([
    Promise.all(children.map((child) => new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', resolve);
    }))),
    new Promise((resolve) => setTimeout(resolve, 2000)),
  ]);
  for (const child of children) {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
  fault.children = [];
  fault.active = false;
  fault.stoppedAt = new Date().toISOString();
  return {
    code: 200,
    body: {
      active: false,
      stoppedAt: fault.stoppedAt,
      targetEntity: TARGET_ENTITY,
      faultId: fault.id,
    },
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (req.url === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'task84-workload' }));
    return;
  }
  if (req.url === '/metadata') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(metadata()));
    return;
  }
  if (url.pathname === '/fault/status' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(faultView()));
    return;
  }
  if (url.pathname === '/fault/start' && req.method === 'POST') {
    const result = startFault(Number(url.searchParams.get('workers') || 2), Number(url.searchParams.get('durationMs') || 30000));
    res.writeHead(result.code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result.body));
    return;
  }
  if (url.pathname === '/fault/stop' && req.method === 'POST') {
    const result = await stopFault();
    res.writeHead(result.code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result.body));
    return;
  }
  if (req.url === '/cpu') {
    const started = process.hrtime.bigint();
    const iterations = burn(WORK_MS);
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    requests += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, iterations, elapsedMs, requests }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'NOT_FOUND' }));
});

server.listen(PORT, '0.0.0.0', () => {
  process.stdout.write(JSON.stringify({ event: 'LISTENING', port: PORT, pid: process.pid }) + '\n');
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
