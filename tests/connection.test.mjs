import test from 'node:test';
import assert from 'node:assert/strict';
import { keepConnected } from '../web/connection.js';

/** A page, its sockets and a clock that moves only when told to. */
function setup({ hidden = false } = {}) {
  const page = Object.assign(new EventTarget(), { hidden });
  const sockets = [];
  const timers = new Map();
  let now = 0, id = 0, drops = 0;
  const open = () => {
    const socket = Object.assign(new EventTarget(), { closed: false, close() { this.closed = true; } });
    sockets.push(socket);
    return socket;
  };
  keepConnected(open, () => { drops += 1; }, {
    page,
    later: (run, ms) => { timers.set(++id, { run, at: now + ms }); return id; },
    cancel: (timer) => timers.delete(timer),
  });
  return {
    sockets,
    drops: () => drops,
    live: () => sockets.filter((s) => !s.closed).length,
    show(visible) { page.hidden = !visible; page.dispatchEvent(new Event('visibilitychange')); },
    snapshot: () => sockets.at(-1).dispatchEvent(new Event('message')),
    drop(socket = sockets.at(-1)) { socket.closed = true; socket.dispatchEvent(new Event('close')); },
    wait(seconds) {
      const end = now + seconds * 1000;
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].run();
      }
      now = end;
    },
  };
}

test('a visible page stays connected and replaces a dropped connection', () => {
  const t = setup();
  t.snapshot(); t.wait(3600); t.snapshot();
  assert.equal(t.sockets.length, 1);
  t.drop();
  assert.equal(t.drops(), 1);
  t.wait(1.4);
  assert.equal(t.live(), 0);
  t.wait(0.1);
  assert.equal(t.live(), 1);
});

test('a quick tab switch keeps the connection', () => {
  const t = setup();
  for (let i = 0; i < 5; i += 1) { t.show(false); t.wait(29); t.show(true); t.wait(29); }
  assert.equal(t.sockets.length, 1);
  assert.equal(t.live(), 1);
});

test('a hidden page takes one snapshot a minute, and connects at once when shown', () => {
  const t = setup();
  t.show(false); t.wait(30);
  assert.equal(t.live(), 0);
  for (let minute = 1; minute <= 5; minute += 1) {
    t.wait(60);
    assert.equal(t.live(), 1);
    t.snapshot();
    assert.equal(t.live(), 0, 'closed after its snapshot');
    assert.equal(t.sockets.length, 1 + minute);
  }
  t.show(true);
  assert.equal(t.live(), 1, 'no waiting for a timer');
  t.snapshot(); t.wait(3600);
  assert.equal(t.sockets.length, 7, 'no leftover timer opens another');
  assert.equal(t.live(), 1);
  assert.equal(t.drops(), 0, 'resting is not shown as an outage');
});

test('the late close event of a rested connection does not disturb its replacement', () => {
  const t = setup();
  t.show(false); t.wait(30); t.show(true);
  t.drop(t.sockets[0]); t.wait(60);
  assert.equal(t.sockets.length, 2);
  assert.equal(t.drops(), 0);
});

test('shown while its minute refresh is still connecting, it keeps that connection', () => {
  const t = setup();
  t.show(false); t.wait(90);
  assert.equal(t.live(), 1);
  t.show(true); t.snapshot(); t.wait(60);
  assert.equal(t.sockets.length, 2);
  assert.equal(t.live(), 1);
});

test('a server that is down is retried once a minute while hidden and at once when shown', () => {
  const t = setup();
  t.show(false); t.wait(30);
  for (let i = 0; i < 3; i += 1) { t.wait(60); t.drop(); }
  assert.equal(t.sockets.length, 4);
  t.show(true);
  assert.equal(t.sockets.length, 5);
  t.drop(); t.wait(1.5);
  assert.equal(t.sockets.length, 6);
});

test('a page opened in the background loads once and then rests', () => {
  const t = setup({ hidden: true });
  t.snapshot();
  assert.equal(t.live(), 1);
  t.wait(30);
  assert.equal(t.live(), 0);
});
