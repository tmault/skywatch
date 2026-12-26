// Rebuild full world snapshots from the server's `/ws?patch=1` frames (see
// server/src/patch.rs). Full `delta` frames still work, for servers without patches.

/** One connection's feed: pass each frame, get the full snapshot or null. */
export function createWorldFeed() {
  let world = null;
  return (frame) => {
    if (frame.type === 'snapshot' || frame.type === 'delta') {
      world = frame.snapshot;
      return world;
    }
    if (frame.type !== 'patch' || !world) return null;
    const changes = new Map((frame.aircraft ?? []).map((change) => [change.id, change]));
    // Changed aircraft become new objects, so earlier snapshots stay as they were.
    const merge = (id, old) => {
      const change = changes.get(id);
      if (!change) return old;
      const next = { ...old, ...change.set };
      for (const key of change.unset ?? []) delete next[key];
      return next;
    };
    const known = new Map(world.aircraft.map((a) => [a.id, a]));
    const ids = frame.order ?? known.keys();
    world = {
      ...world,
      ...frame.world,
      sim_time: frame.sim_time,
      aircraft: Array.from(ids, (id) => merge(id, known.get(id))),
    };
    return world;
  };
}
