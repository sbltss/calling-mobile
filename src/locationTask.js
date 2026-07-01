// Background location task.
//
// Registered at app startup (imported from index.js) so it exists before any
// background location event fires. While a responder is on an incident, expo-
// location delivers position updates here — even when the app is backgrounded or
// the screen is locked. Every fix is appended to a durable offline queue (with
// the time it was captured), then we try to flush the queue to the server. If
// there's no internet the points just accumulate and sync on a later tick or on
// reconnect — so the command center can track where the responder was offline.
// The task can't rely on React state, so its context (server URL, ticket,
// identity) is read from AsyncStorage, written by startBackgroundLocation().
import * as TaskManager from 'expo-task-manager';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { enqueuePoints, flushQueue } from './offlineQueue';

export const LOCATION_TASK_NAME = 'responder-background-location';
export const BG_CONFIG_KEY = 'responder-bg-config';

// Defining the task can throw if it's somehow registered twice; guard it so a
// failure here never crashes app startup (this module is imported from index.js).
try {
  TaskManager.defineTask(LOCATION_TASK_NAME, async ({ data, error }) => {
    if (error) {
      console.warn('[bg-location] task error:', error.message);
      return;
    }
    const locations = data?.locations;
    if (!locations || locations.length === 0) return;

    let cfg;
    try {
      const raw = await AsyncStorage.getItem(BG_CONFIG_KEY);
      cfg = raw ? JSON.parse(raw) : null;
    } catch (e) {
      console.warn('[bg-location] config read failed:', e?.message);
      cfg = null;
    }
    if (!cfg || !cfg.serverUrl) return; // tracking stopped / not configured

    // Queue EVERY fix in the batch with its real capture time, so an offline
    // stretch is reconstructed faithfully rather than collapsed to one point.
    const points = locations
      .map((l) => {
        const { latitude, longitude, accuracy } = l.coords || {};
        if (typeof latitude !== 'number' || typeof longitude !== 'number') return null;
        const ts = l.timestamp || Date.now();
        return {
          id: `${ts}-${Math.random().toString(36).slice(2, 8)}`,
          ticket: cfg.ticket || null,
          commandCenterId: cfg.commandCenterId || 'default',
          responderKey: cfg.responderKey || null,
          name: cfg.name || null,
          role: cfg.role || 'Responder',
          lat: latitude,
          lng: longitude,
          accuracy: accuracy ?? null,
          recordedAt: new Date(ts).toISOString(),
          source: 'background',
        };
      })
      .filter(Boolean);

    if (points.length === 0) return;
    await enqueuePoints(points);
    // Best-effort sync now; if offline this no-ops and the backlog waits.
    await flushQueue(cfg.serverUrl);
  });
} catch (e) {
  console.error('[bg-location] task definition failed:', e?.message);
}
