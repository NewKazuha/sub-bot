// Tests for scripts/watchdog.sh — the independent fallback that re-arms the
// chained bot-monitor run when a dispatched run dies as `startup_failure`
// (2026-12-07 outage). The GitHub API is replaced by a local stub.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'watchdog.sh');

function jqAvailable() {
  // The script runs under bash, so ask bash — not Node's Windows exec
  // resolution, which cannot execute an extension-less shim.
  try {
    execFileSync('bash', ['-c', 'command -v jq >/dev/null 2>&1'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const SKIP = jqAvailable() ? false : 'jq is not installed on this host';

function isoMinutesAgo(minutes) {
  return new Date(Date.now() - minutes * 60 * 1000).toISOString();
}

async function withStubApi(state, fn) {
  const server = http.createServer((req, res) => {
    const url = req.url || '';
    if (req.method === 'GET' && url.startsWith('/repos/o/r/actions/workflows/bot-monitor.yml/runs')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ total_count: state.runs.length, workflow_runs: state.runs }));
      return;
    }
    if (req.method === 'GET' && /^\/repos\/o\/r\/actions\/runs\/\d+\/jobs/.test(url)) {
      const id = Number(url.match(/^\/repos\/o\/r\/actions\/runs\/(\d+)\/jobs/)[1]);
      const jobs = (state.jobsByRun && state.jobsByRun[id]) || [];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ total_count: jobs.length, jobs }));
      return;
    }
    if (req.method === 'POST' && /^\/repos\/o\/r\/actions\/runs\/\d+\/cancel$/.test(url)) {
      const id = Number(url.match(/^\/repos\/o\/r\/actions\/runs\/(\d+)\/cancel$/)[1]);
      state.cancellations = (state.cancellations || 0) + 1;
      const run = state.runs.find((r) => r.id === id);
      if (run) {
        run.status = 'completed';
        run.conclusion = 'cancelled';
      }
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    if (req.method === 'GET' && url.startsWith('/repos/o/r/actions/runs/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state.runs[0]));
      return;
    }
    if (req.method === 'POST' && url.endsWith('/dispatches')) {
      state.dispatches += 1;
      if (state.afterDispatch) state.runs = [state.afterDispatch, ...state.runs];
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"message":"Not Found"}');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function runWatchdog(env) {
  return new Promise((resolve) => {
    const child = spawn('bash', [SCRIPT], {
      cwd: ROOT,
      env: {
        ...process.env,
        GH_PAT: 'test-token',
        REPO: 'o/r',
        WORKFLOW: 'bot-monitor.yml',
        VERIFY_SLEEP_SECONDS: '0',
        ...env,
      },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
  });
}

test('watchdog leaves a running monitor alone', { skip: SKIP }, async () => {
  const state = {
    runs: [{ id: 11, status: 'in_progress', conclusion: null, created_at: isoMinutesAgo(30) }],
    dispatches: 0,
  };
  await withStubApi(state, async (api) => {
    const { code, out } = await runWatchdog({ GITHUB_API_URL: api, DRY_RUN: '1' });
    assert.equal(code, 0, out);
    assert.match(out, /monitor is alive \(in_progress\)/);
    assert.equal(state.dispatches, 0);
  });
});

test('watchdog re-arms the monitor when a queued run has no jobs for too long', { skip: SKIP }, async () => {
  const state = {
    runs: [{ id: 20, status: 'queued', conclusion: null, created_at: isoMinutesAgo(20), updated_at: isoMinutesAgo(20) }],
    jobsByRun: { 20: [] },
    dispatches: 0,
    cancellations: 0,
    afterDispatch: { id: 21, status: 'queued', conclusion: null, created_at: isoMinutesAgo(0), updated_at: isoMinutesAgo(0) },
  };
  await withStubApi(state, async (api) => {
    const { code, out } = await runWatchdog({ GITHUB_API_URL: api, DRY_RUN: '0', STUCK_QUEUED_MINUTES: '15' });
    assert.equal(code, 0, out);
    assert.match(out, /queued run 20 has no jobs after \d+ min \(stuck after 15 min\)/);
    assert.match(out, /cancelled stuck queued run 20/);
    assert.match(out, /new run: id=21 status=queued/);
    assert.equal(state.cancellations, 1);
    assert.equal(state.dispatches, 1);
  });
});

test('watchdog leaves a freshly queued run alone even without a job yet', { skip: SKIP }, async () => {
  const state = {
    runs: [{ id: 22, status: 'queued', conclusion: null, created_at: isoMinutesAgo(2), updated_at: isoMinutesAgo(2) }],
    jobsByRun: { 22: [] },
    dispatches: 0,
    cancellations: 0,
  };
  await withStubApi(state, async (api) => {
    const { code, out } = await runWatchdog({ GITHUB_API_URL: api, DRY_RUN: '1', STUCK_QUEUED_MINUTES: '15' });
    assert.equal(code, 0, out);
    assert.match(out, /monitor is alive \(queued, no job yet, \d+ min < 15 min\)/);
    assert.equal(state.dispatches, 0);
    assert.equal(state.cancellations || 0, 0);
  });
});

test('watchdog leaves a queued run that already has a job alone', { skip: SKIP }, async () => {
  const state = {
    runs: [{ id: 23, status: 'queued', conclusion: null, created_at: isoMinutesAgo(30), updated_at: isoMinutesAgo(30) }],
    jobsByRun: { 23: [{ id: 230, status: 'queued' }] },
    dispatches: 0,
    cancellations: 0,
  };
  await withStubApi(state, async (api) => {
    const { code, out } = await runWatchdog({ GITHUB_API_URL: api, DRY_RUN: '0', STUCK_QUEUED_MINUTES: '15' });
    assert.equal(code, 0, out);
    assert.match(out, /monitor is alive \(queued, 1 job\(s\)\)/);
    assert.equal(state.dispatches, 0);
    assert.equal(state.cancellations || 0, 0);
  });
});

test('watchdog does not treat a queued run as stuck while another run is in progress', { skip: SKIP }, async () => {
  const state = {
    runs: [
      { id: 25, status: 'queued', conclusion: null, created_at: isoMinutesAgo(20), updated_at: isoMinutesAgo(20) },
      { id: 24, status: 'in_progress', conclusion: null, created_at: isoMinutesAgo(21), updated_at: isoMinutesAgo(21) },
    ],
    jobsByRun: { 25: [] },
    dispatches: 0,
    cancellations: 0,
  };
  await withStubApi(state, async (api) => {
    const { code, out } = await runWatchdog({ GITHUB_API_URL: api, DRY_RUN: '0', STUCK_QUEUED_MINUTES: '15' });
    assert.equal(code, 0, out);
    assert.match(out, /another run is in_progress; queued run 25 is waiting for it/);
    assert.equal(state.dispatches, 0);
    assert.equal(state.cancellations || 0, 0);
  });
});

test('watchdog treats a fresh completed run as a healthy chain using updated_at', { skip: SKIP }, async () => {
  const state = {
    // Even if created_at was 28 min ago (a full 25m monitor window), updated_at
    // 2 min ago means the chain step just finished and is healthy.
    runs: [{
      id: 12,
      status: 'completed',
      conclusion: 'success',
      created_at: isoMinutesAgo(28),
      updated_at: isoMinutesAgo(2),
    }],
    dispatches: 0,
  };
  await withStubApi(state, async (api) => {
    const { code, out } = await runWatchdog({ GITHUB_API_URL: api, DRY_RUN: '1', STALE_MINUTES: '10' });
    assert.equal(code, 0, out);
    assert.match(out, /chain looks healthy/);
    assert.equal(state.dispatches, 0);
  });
});

test('watchdog immediately re-arms a fresh startup_failure without waiting stale_minutes', { skip: SKIP }, async () => {
  const state = {
    runs: [{
      id: 18,
      status: 'completed',
      conclusion: 'startup_failure',
      created_at: isoMinutesAgo(1),
      updated_at: isoMinutesAgo(1),
    }],
    dispatches: 0,
    afterDispatch: { id: 19, status: 'queued', conclusion: null, created_at: isoMinutesAgo(0), updated_at: isoMinutesAgo(0) },
  };
  await withStubApi(state, async (api) => {
    const { code, out } = await runWatchdog({ GITHUB_API_URL: api, DRY_RUN: '0', STALE_MINUTES: '10' });
    assert.equal(code, 0, out);
    assert.match(out, /chain is dead \(startup_failure/);
    assert.equal(state.dispatches, 1);
  });
});

test('watchdog reports a stale chain and does not dispatch in dry-run', { skip: SKIP }, async () => {
  const state = {
    runs: [{ id: 13, status: 'completed', conclusion: 'startup_failure', created_at: isoMinutesAgo(40) }],
    dispatches: 0,
  };
  await withStubApi(state, async (api) => {
    const { code, out } = await runWatchdog({ GITHUB_API_URL: api, DRY_RUN: '1', STALE_MINUTES: '10' });
    assert.equal(code, 0, out);
    assert.match(out, /chain is dead/);
    assert.match(out, /would dispatch bot-monitor\.yml/);
    assert.equal(state.dispatches, 0);
  });
});

test('watchdog dispatches a stale chain and re-arms it', { skip: SKIP }, async () => {
  const state = {
    runs: [{ id: 14, status: 'completed', conclusion: 'startup_failure', created_at: isoMinutesAgo(40) }],
    dispatches: 0,
    afterDispatch: { id: 15, status: 'queued', conclusion: null, created_at: isoMinutesAgo(0) },
  };
  await withStubApi(state, async (api) => {
    const { code, out } = await runWatchdog({ GITHUB_API_URL: api, DRY_RUN: '0', STALE_MINUTES: '10' });
    assert.equal(code, 0, out);
    assert.match(out, /dispatch accepted/);
    assert.match(out, /new run: id=15 status=queued/);
    assert.equal(state.dispatches, 1);
  });
});

test('watchdog fails loudly when the dispatched run dies at startup', { skip: SKIP }, async () => {
  const state = {
    runs: [{ id: 16, status: 'completed', conclusion: 'success', created_at: isoMinutesAgo(40) }],
    dispatches: 0,
    afterDispatch: { id: 17, status: 'completed', conclusion: 'startup_failure', created_at: isoMinutesAgo(0) },
  };
  await withStubApi(state, async (api) => {
    const { code, out } = await runWatchdog({ GITHUB_API_URL: api, DRY_RUN: '0', STALE_MINUTES: '10' });
    assert.equal(code, 1, out);
    assert.match(out, /failed at startup/);
    assert.equal(state.dispatches, 1);
  });
});

test('watchdog refuses to run without a PAT', { skip: SKIP }, async () => {
  const { code, out } = await runWatchdog({ GH_PAT: '', GITHUB_API_URL: 'http://127.0.0.1:1' });
  assert.equal(code, 1, out);
  assert.match(out, /GH_PAT is not set/);
});
