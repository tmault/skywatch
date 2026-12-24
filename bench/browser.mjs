// Browser benchmark: replays one recorded snapshot stream into any web/ build and
// reports draw calls, triangles, CPU and GPU time per frame. No dependencies.
//
//   node bench/browser.mjs --record ws://127.0.0.1:8422/ws --frames /tmp/frames.json
//   node bench/browser.mjs --web web --frames /tmp/frames.json [--copies 2] [--shot out.png]
//
// --freeze N steps a virtual clock through N frames and then holds it, so --shot
// is reproducible and two builds can be compared pixel by pixel. --select CALLSIGN
// follows that aircraft with the radio panel open (it must be in the activity list).
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { parseArgs } from 'node:util';

const { values: opt } = parseArgs({ options: {
  record: { type: 'string' }, frames: { type: 'string' }, web: { type: 'string', default: 'web' },
  seconds: { type: 'string', default: '10' }, copies: { type: 'string', default: '1' },
  select: { type: 'string' }, shot: { type: 'string' }, freeze: { type: 'string' },
  chromium: { type: 'string', default: 'chromium' }, angle: { type: 'string', default: 'gl' },
} });
const seconds = Number(opt.seconds);

if (opt.record) {
  const frames = [];
  const ws = new WebSocket(opt.record);
  ws.onmessage = (e) => frames.push(JSON.parse(e.data).snapshot);
  await new Promise((r) => setTimeout(r, seconds * 1000));
  ws.close();
  writeFileSync(opt.frames, JSON.stringify(frames));
  console.log(`recorded ${frames.length} frames, ${frames.at(-1).aircraft.length} aircraft`);
  process.exit(0);
}

const frames = JSON.parse(readFileSync(opt.frames, 'utf8'));
// Busier skies: clone every aircraft with a new id, offset so copies do not overlap.
for (const frame of frames) {
  const base = frame.aircraft;
  for (let c = 1; c < Number(opt.copies); c++) {
    frame.aircraft = frame.aircraft.concat(base.map((a) => ({
      ...a, id: a.id + c * 100000, tanker_id: a.tanker_id && a.tanker_id + c * 100000,
      position: [a.position[0] - 40 * c, a.position[1] + 25 * c, a.position[2]],
    })));
  }
}
const payload = JSON.stringify(frames.map((snapshot) => JSON.stringify({ type: 'delta', snapshot })));

// Runs before the app: a WebSocket that replays the recording, and counters
// around every animation frame.
function instrument(freezeAt, callsign) {
  window.__select = () => {
    const hit = [...document.querySelectorAll('#hud-layer *')]
      .find((e) => !e.children.length && e.textContent.trim() === callsign);
    hit?.click();
    return Boolean(hit);
  };
  const bench = (window.__bench = { on: false, frames: [], gpu: [], draws: 0, tris: 0, gl: null });
  window.WebSocket = class extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    constructor() {
      super();
      fetch('/__frames').then((r) => r.json()).then((recorded) => {
        this.dispatchEvent(new Event('open'));
        let i = 0;
        const next = () => {
          const data = recorded[i % recorded.length];
          i += 1;
          const t0 = performance.now();
          this.dispatchEvent(new MessageEvent('message', { data }));
          if (bench.on) bench.message = (bench.message || []).concat(performance.now() - t0);
        };
        next();
        if (freezeAt === null) setInterval(next, 50);
        else bench.next = next;
      });
    }
    send() {}
    close() {}
  };
  const proto = WebGL2RenderingContext.prototype;
  for (const [name, arg, inst] of [['drawElements', 1], ['drawArrays', 2], ['drawElementsInstanced', 1, 4], ['drawArraysInstanced', 2, 3]]) {
    const original = proto[name];
    proto[name] = function (...args) {
      bench.gl = this;
      bench.draws += 1;
      if (args[0] === 4) bench.tris += (args[arg] / 3) * (inst ? args[inst] : 1);
      return original.apply(this, args);
    };
  }
  const raf = window.requestAnimationFrame.bind(window);
  const realNow = performance.now.bind(performance);
  if (freezeAt !== null) {
    let seed = 1;
    Math.random = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    let step = 0;
    performance.now = () => 1000 + step * (1000 / 60);
    bench.step = () => {
      if (!bench.next) return;
      if (step >= freezeAt) { bench.frozen = true; return; }
      step += 1;
      seed = step * 7919 + 1; // same smoke however many ids each build has drawn
      if (step % 3 === 0) bench.next();
      if (step === 60 && callsign && !window.__select()) console.error(`${callsign} is not in the activity list`);
    };
  }
  const pending = [];
  window.requestAnimationFrame = (cb) => raf((t) => {
    bench.step?.();
    const gl = bench.gl;
    const ext = bench.on && gl && (bench.ext ??= gl.getExtension('EXT_disjoint_timer_query_webgl2'));
    const query = ext && pending.length < 8 ? gl.createQuery() : null;
    if (query) gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
    bench.draws = bench.tris = 0;
    const t0 = realNow();
    cb(t);
    const cpu = realNow() - t0;
    if (query) { gl.endQuery(ext.TIME_ELAPSED_EXT); pending.push(query); }
    if (bench.on) bench.frames.push([cpu, bench.draws, bench.tris, t0]);
    while (pending.length && gl.getQueryParameter(pending[0], gl.QUERY_RESULT_AVAILABLE)) {
      const q = pending.shift();
      if (!gl.getParameter(ext.GPU_DISJOINT_EXT)) bench.gpu.push(gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6);
      gl.deleteQuery(q);
    }
  });
}

const root = resolve(opt.web);
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  if (path === '/__frames') return res.setHeader('content-type', 'application/json').end(payload);
  if (path === '/config.json') return res.setHeader('content-type', 'application/json').end('{"theme":"alpine"}');
  const file = resolve(join(root, path === '/' ? 'index.html' : path));
  if (!file.startsWith(root + sep)) return res.writeHead(403).end();
  try { res.setHeader('content-type', TYPES[extname(file)] || 'application/octet-stream').end(readFileSync(file)); }
  catch { res.writeHead(404).end(); }
}).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));

const profile = mkdtempSync(join(tmpdir(), 'skywatch-bench-'));
const browser = spawn(opt.chromium, [
  '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--window-size=1920,1080',
  '--use-gl=angle', `--use-angle=${opt.angle}`, '--ignore-gpu-blocklist', '--enable-unsafe-swiftshader',
  '--disable-gpu-vsync', '--disable-frame-rate-limit', '--no-first-run', 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
const endpoint = await new Promise((ok, fail) => {
  let log = '';
  browser.stderr.on('data', (d) => { log += d; const m = log.match(/ws:\/\/\S+/); if (m) ok(m[0]); });
  browser.once('exit', () => fail(new Error(log)));
});
try {
  const targets = await (await fetch(`http://${new URL(endpoint).host}/json`)).json();
  const cdp = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((r) => { cdp.onopen = r; });
  let seq = 0;
  const waiting = new Map();
  cdp.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.method === 'Runtime.exceptionThrown') console.error('page error:', m.params.exceptionDetails.exception?.description);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') console.error('console:', m.params.args.map((a) => a.value).join(' '));
    waiting.get(m.id)?.(m.result);
    waiting.delete(m.id);
  };
  const send = (method, params = {}) => new Promise((r) => { waiting.set(++seq, r); cdp.send(JSON.stringify({ id: seq, method, params })); });
  const evaluate = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result.value;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${instrument})(${opt.freeze ?? 'null'}, ${JSON.stringify(opt.select ?? null)})` });
  await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
  if (opt.freeze) while (!await evaluate(`Boolean(window.__bench?.next)`)) await sleep(50);
  await sleep(opt.freeze ? 1000 : 5000);
  if (opt.select && !opt.freeze) {
    if (!await evaluate('window.__select()')) console.error(`${opt.select} is not in the activity list`);
    await sleep(1500);
  }
  if (opt.freeze) while (!await evaluate('__bench.frozen')) await sleep(100);
  await evaluate('__bench.on = true');
  await sleep(seconds * 1000);
  const r = await evaluate(`(() => { __bench.on = false; const g = __bench.gl; const i = g.getExtension('WEBGL_debug_renderer_info');
    return { frames: __bench.frames, gpu: __bench.gpu, message: __bench.message, radio: !document.getElementById('radio-panel').hidden,
      count: document.getElementById('hud-count').textContent, gpuName: i && g.getParameter(i.UNMASKED_RENDERER_WEBGL) }; })()`);
  const pick = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? +s[Math.min(s.length - 1, Math.floor(s.length * p))].toFixed(3) : null; };
  const col = (i) => r.frames.map((f) => f[i]);
  console.log(JSON.stringify({
    scene: r.count, gpu: r.gpuName, radioOpen: r.radio, frames: r.frames.length,
    fps: +((r.frames.length - 1) / ((r.frames.at(-1)[3] - r.frames[0][3]) / 1000)).toFixed(1),
    drawCalls: pick(col(1), 0.5), triangles: Math.round(pick(col(2), 0.5)),
    cpuMs: { p50: pick(col(0), 0.5), p95: pick(col(0), 0.95) },
    gpuMs: { p50: pick(r.gpu, 0.5), p95: pick(r.gpu, 0.95) },
    messageMs: { p50: pick(r.message || [], 0.5) },
  }, null, 1));
  if (opt.shot) {
    if (opt.freeze) await evaluate(`document.getElementById('hud-layer').style.display = 'none'`);
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(opt.shot, Buffer.from(data, 'base64'));
  }
} finally {
  browser.kill();
  await new Promise((r) => browser.once('exit', r));
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  server.close();
}
