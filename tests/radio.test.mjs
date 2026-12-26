import test from 'node:test';
import assert from 'node:assert/strict';

/** Just enough of a page for the radio panel: every element is a bare stand-in. */
function element() {
  return Object.assign(new EventTarget(), {
    hidden: false, value: '', textContent: '', style: {}, children: [],
    classList: { add() {}, remove() {}, toggle() {} },
    focus() {}, blur() {}, hasAttribute: () => false, getAttribute: () => null,
    replaceChildren() { this.children = []; },
    appendChild(child) { this.children.push(child); },
  });
}
const elements = new Map();
globalThis.document = {
  getElementById(id) {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  },
  createElement: element,
  createTextNode: (textContent) => ({ textContent }),
};
const { setupRadio, openRadio } = await import('../web/radio.js');

const get = (id) => document.getElementById(id);
const click = (id) => get(id).dispatchEvent(new Event('click'));
const log = () => get('radio-log').children.map((line) => (line.children ?? []).map((part) => part.textContent).join(''));

let connected = false;
const sent = [];
const deliver = (...frame) => { if (connected) sent.push(frame); return connected; };
setupRadio({
  send: (...args) => deliver('message', ...args),
  approve: (...args) => deliver('approve', ...args),
  reject: (...args) => deliver('reject', ...args),
});

test('a message, approval or rejection made while reconnecting is reported, not lost', () => {
  openRadio({ id: 7, callsign: 'SKY7', state: 'holding', driver: 'opencode', approval_request_id: 'r1' });
  get('radio-text').value = 'hold short';
  for (const button of ['radio-send', 'radio-approve', 'radio-reject']) click(button);
  assert.deepEqual(sent, []);
  assert.equal(get('radio-text').value, 'hold short', 'the draft is kept');
  assert.equal(log().length, 3);
  for (const line of log()) assert.match(line, /^error: not sent/);

  connected = true;
  for (const button of ['radio-send', 'radio-approve', 'radio-reject']) click(button);
  assert.deepEqual(sent, [['message', 7, 'hold short'], ['approve', 7, 'r1'], ['reject', 7, 'r1']]);
  assert.equal(get('radio-text').value, '');
  assert.deepEqual(log().slice(3), ['You: hold short', 'You: approval requested.']);
});
