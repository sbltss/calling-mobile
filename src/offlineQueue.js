// Durable offline queue for responder location points.
//
// Every background location fix is appended here (with the timestamp it was
// actually captured) BEFORE we try to send it. When the device has no internet,
// points simply accumulate; the moment connectivity returns — either the next
// background tick or a socket reconnect — flushQueue() drains the backlog to the
// server in chunks, preserving each point's original capture time. This lets the
// command center reconstruct exactly where the responder was while offline.
import AsyncStorage from '@react-native-async-storage/async-storage';

const QUEUE_KEY = 'responder-loc-queue';
const MAX_QUEUE = 5000;   // ~ days of points at 30s; drop oldest beyond this
const CHUNK = 200;        // points per batch request (~50kb; server body limit 1mb)

let flushing = false;     // prevents overlapping flushes in one JS context

async function readQueue() {
  try {
    const raw = await AsyncStorage.getItem(QUEUE_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch (_) {
    return [];
  }
}

async function writeQueue(arr) {
  try {
    await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(arr));
  } catch (e) {
    console.warn('[offline-queue] write failed:', e?.message);
  }
}

// Append one or more points. Each point should already carry its fields
// (lat/lng/accuracy/recordedAt/ticket/commandCenterId/responderKey/name/role)
// and a unique `id`.
export async function enqueuePoints(points) {
  if (!points || points.length === 0) return;
  const queue = await readQueue();
  const next = queue.concat(points);
  // Keep only the most recent MAX_QUEUE if we somehow overflow.
  await writeQueue(next.length > MAX_QUEUE ? next.slice(next.length - MAX_QUEUE) : next);
}

export async function queueSize() {
  return (await readQueue()).length;
}

// Drain the queue to the server in chunks. No-op (and safe) when the queue is
// empty or there's no connectivity — failed chunks are left for the next try.
export async function flushQueue(serverUrl) {
  if (flushing || !serverUrl) return;
  flushing = true;
  try {
    let queue = await readQueue();
    while (queue.length > 0) {
      const chunk = queue.slice(0, CHUNK);
      let res;
      try {
        res = await fetch(`${serverUrl}/api/responder-locations/batch`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ points: chunk }),
        });
      } catch (_) {
        break; // offline / network error — keep the backlog, retry later
      }
      if (!res.ok) break; // server-side issue — don't drop data
      // Remove the synced ids, re-reading so points enqueued during the request
      // (e.g. a concurrent background tick) aren't lost.
      const syncedIds = new Set(chunk.map((p) => p.id));
      const current = await readQueue();
      const remaining = current.filter((p) => !syncedIds.has(p.id));
      await writeQueue(remaining);
      queue = remaining;
    }
  } finally {
    flushing = false;
  }
}
