// Keeps the page connected while it can be seen. A hidden tab draws nothing, so it
// takes one snapshot a minute instead of 20 a second: enough to keep alert ages right.

const RETRY = 1500;         // ms before replacing a connection that dropped
const REST_AFTER = 30_000;  // ms hidden before resting, so quick tab switches cost nothing
const REST_REFRESH = 60_000; // ms between snapshots while resting

/**
 * `open` returns a new WebSocket whose first message is a full snapshot. `onDrop` runs
 * when a connection is lost, but not when it is closed on purpose to rest.
 */
export function keepConnected(open, onDrop, { page = document, later = setTimeout, cancel = clearTimeout } = {}) {
  let socket = null;
  let resting = false;
  let reopenTimer;
  let restTimer;

  function connect() {
    const current = open();
    socket = current;
    current.addEventListener('message', () => {
      if (resting && socket === current) disconnect();
    });
    current.addEventListener('close', () => {
      if (socket !== current) return; // closed on purpose, or already replaced
      socket = null;
      onDrop();
      reopenTimer = later(connect, resting ? REST_REFRESH : RETRY);
    });
  }

  function disconnect() {
    const current = socket;
    socket = null;
    current.close();
    reopenTimer = later(connect, REST_REFRESH);
  }

  function rest() {
    resting = true;
    if (socket) disconnect();
  }

  function visibilityChanged() {
    cancel(restTimer);
    if (page.hidden) {
      restTimer = later(rest, REST_AFTER);
    } else if (resting) {
      resting = false;
      cancel(reopenTimer);
      if (!socket) connect();
    }
  }

  page.addEventListener('visibilitychange', visibilityChanged);
  connect();
  visibilityChanged();
}
