// Server benchmark (Linux): runs one or more skywatch-server binaries side by side
// against the same mock backends and reports CPU use (child processes included)
// and how long each poll takes. No dependencies.
//
//   node bench/server.mjs --bin old=/path/to/skywatch-server --bin new=server/target/release/skywatch-server
//
// --t3-home DIR also reads the T3 projection database in DIR (read-only) in the
// "t3" scenario; without it only linked-device polling is exercised there.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values: opt } = parseArgs({ options: {
  bin: { type: 'string', multiple: true }, seconds: { type: 'string', default: '46' },
  latency: { type: 'string', default: '10' }, 't3-home': { type: 'string' },
} });
const seconds = Number(opt.seconds), latency = Number(opt.latency);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HZ = 100; // USER_HZ, fixed on Linux

const range = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const tools = {
  t3_environment_links: () => ({ links: range(3, (i) => ({ environmentId: `env-${i}`, label: `Device ${i}`, status: 'reachable' })) }),
  t3_project_list: (a) => ({ projects: range(8, (i) => ({ id: `${a.environmentId}-p${i}`, title: `Project ${i}` })), nextCursor: null }),
  t3_thread_list: (a) => ({ threads: range(20, (i) => ({ threadId: `${a.environmentId}-${a.settled}-${i}`, title: `Thread ${i}`,
    projectId: `${a.environmentId}-p${i % 8}`, status: 'idle', settled: a.settled, updatedAt: new Date().toISOString() })), nextCursor: null }),
  list_scheduled_tasks: (a) => ({ tasks: [{ scheduledTaskId: `${a.projectId}-task`, title: 'Job', enabled: true, schedule: { type: 'interval', everyMs: 60000 } }] }),
};
function mcp(body) {
  if (body.method === 'initialize') return { protocolVersion: '2025-06-18', capabilities: {} };
  return { structuredContent: tools[body.params.name](body.params.arguments) };
}
function openCode(path, query) {
  if (path === '/api/session') return { data: query.includes('archived=true') ? [] : range(30, (i) => ({ id: `ses_${i}`, projectID: 'prj', title: `Session ${i}`,
    time: { updated: Date.now() } })), cursor: { next: null } };
  if (path === '/api/session/active') return { data: Object.fromEntries(range(5, (i) => [`ses_${i}`, { type: 'running' }])) };
  if (path === '/api/project') return [{ id: 'prj', name: 'Project', canonical: '/workspace' }];
  return { data: [], cursor: { next: null } };
}

/** A backend that answers after a fixed delay and records when it was busy. */
async function backend(answer) {
  const log = [];
  const server = createServer(async (req, res) => {
    const at = performance.now();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    await sleep(latency);
    const reply = answer(req, raw);
    if (reply === undefined) { res.writeHead(202).end(); return; }
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'bench' }).end(JSON.stringify(reply));
    log.push([at, performance.now()]);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { log, url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
}
/** Wall time of each burst of requests; polls are seconds apart. */
function polls(log) {
  const bursts = [];
  for (const [from, to] of log.sort((a, b) => a[0] - b[0])) {
    const last = bursts.at(-1);
    if (last && from - last[1] < 1000) last[1] = Math.max(last[1], to), last[2]++;
    else bursts.push([from, to, 1]);
  }
  return bursts.slice(1, -1).map(([from, to, requests]) => ({ ms: to - from, requests }));
}
function cpuSeconds(pid) {
  const fields = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
  return fields.slice(11, 15).reduce((sum, v) => sum + Number(v), 0) / HZ; // own + reaped children
}

const temp = mkdtempSync(join(tmpdir(), 'skywatch-bench-'));
const token = join(temp, 'token');
writeFileSync(token, 'bench');
mkdirSync(join(temp, 't3', 'userdata'), { recursive: true });
if (opt['t3-home']) symlinkSync(join(resolve(opt['t3-home']), 'userdata', 'statev2.sqlite'), join(temp, 't3', 'userdata', 'statev2.sqlite'));

const scenarios = {
  'demo, no browser': { env: () => ({ SKYWATCH_T3: '0' }) },
  'demo, one browser': { client: true, env: () => ({ SKYWATCH_T3: '0' }) },
  't3, one browser': {
    client: true,
    answer: (_, raw) => { const body = JSON.parse(raw); return body.id === undefined ? undefined : { jsonrpc: '2.0', id: body.id, result: mcp(body) }; },
    env: (url) => ({ SKYWATCH_T3: '1', SKYWATCH_T3_MCP_URL: `${url}/mcp`, SKYWATCH_T3_TOKEN_FILE: token, T3CODE_HOME: join(temp, 't3'), SKYWATCH_T3_CLI: '/bin/false' }),
  },
  'opencode, one browser': {
    client: true,
    answer: (req) => { const [path, query = ''] = req.url.split('?'); return openCode(path, query); },
    env: (url) => ({ SKYWATCH_DRIVER: 'opencode', SKYWATCH_OPENCODE_URL: url }),
  },
};
// Adapters poll once a minute with nobody watching: use --seconds 120 or more here.
for (const driver of ['t3', 'opencode']) scenarios[`${driver}, no browser`] = { ...scenarios[`${driver}, one browser`], client: false };

async function measure(name, scenario, label, bin, port) {
  const mock = scenario.answer && await backend(scenario.answer);
  const child = spawn(resolve(bin), { stdio: ['ignore', 'ignore', 'inherit'],
    env: { PATH: process.env.PATH, HOME: temp, RUST_LOG: 'error', SKYWATCH_HOST: '127.0.0.1', SKYWATCH_PORT: String(port), ...scenario.env(mock?.url) } });
  try {
    await sleep(2000);
    let bytes = 0, ws;
    if (scenario.client) {
      ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      ws.onmessage = (e) => { bytes += e.data.length; };
    }
    const before = cpuSeconds(child.pid), requests = mock?.log.length;
    await sleep(seconds * 1000);
    const row = { scenario: name, build: label, 'cpu %': +((cpuSeconds(child.pid) - before) / seconds * 100).toFixed(2) };
    ws?.close();
    if (ws) row['KB/s'] = Math.round(bytes / seconds / 1024);
    if (mock) {
      row['requests/min'] = Math.round((mock.log.length - requests) / seconds * 60);
      const seen = polls(mock.log).sort((a, b) => a.ms - b.ms);
      row['poll ms (median)'] = Math.round(seen[seen.length >> 1]?.ms ?? 0);
      row['poll ms (max)'] = Math.round(seen.at(-1)?.ms ?? 0);
      row['requests (max)'] = Math.max(0, ...seen.map((p) => p.requests));
    }
    return row;
  } finally {
    child.kill();
    mock?.close();
  }
}

try {
  let port = 18500;
  const runs = Object.entries(scenarios).flatMap(([name, scenario]) => opt.bin.map((spec) => {
    const [label, bin] = spec.split('=');
    return measure(name, scenario, label, bin, port++);
  }));
  console.table(await Promise.all(runs));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
