// Device geolocation for the mobile app: best-effort foreground fixes plus
// background tracking for responders on an incident.
import * as Location from 'expo-location';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { LOCATION_TASK_NAME, BG_CONFIG_KEY } from './locationTask';

// How often (ms) a responder reports location while on an incident.
// Lowered to 30s for testing (set back to 5 * 60 * 1000 for production).
const PING_INTERVAL_MS = 30 * 1000;

// Resolve to { lat, lng, accuracy } or null. NEVER throws — an emergency call
// (or a responder joining an incident) must proceed even if the user denies
// the location permission or no fix is available.
export async function getDeviceLocation() {
  try {
    const { status } = await Location.requestForegroundPermissionsAsync();
    if (status !== 'granted') return null;

    const pos = await Location.getCurrentPositionAsync({
      accuracy: Location.Accuracy.High,
    });
    return {
      lat: pos.coords.latitude,
      lng: pos.coords.longitude,
      accuracy: pos.coords.accuracy ?? null,
    };
  } catch (e) {
    console.warn('[location] failed:', e?.message);
    return null;
  }
}

// A stable per-device id so a responder's pings group together even across
// reconnects and background restarts. Generated once and cached.
export async function getResponderKey() {
  try {
    let key = await AsyncStorage.getItem('responder-key');
    if (!key) {
      key = `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      await AsyncStorage.setItem('responder-key', key);
    }
    return key;
  } catch (_) {
    // Fall back to an ephemeral key if storage is unavailable.
    return `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

// Begin background location tracking for a responder on an incident. Returns
// true if tracking started. Requires foreground + background permission; if the
// user declines background we still return false (the foreground/join pings and
// any in-app updates still work). `config` = { serverUrl, ticket, name, role,
// commandCenterId, responderKey }.
export async function startBackgroundLocation(config) {
  try {
    const fg = await Location.requestForegroundPermissionsAsync();
    if (fg.status !== 'granted') return false;
    const bg = await Location.requestBackgroundPermissionsAsync();
    if (bg.status !== 'granted') return false;

    // Stash the context the background task needs (it has no React state).
    await AsyncStorage.setItem(BG_CONFIG_KEY, JSON.stringify(config));

    const already = await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK_NAME).catch(
      () => false
    );
    if (already) return true;

    await Location.startLocationUpdatesAsync(LOCATION_TASK_NAME, {
      accuracy: Location.Accuracy.Balanced,
      timeInterval: PING_INTERVAL_MS,
      distanceInterval: 0,
      deferredUpdatesInterval: PING_INTERVAL_MS,
      pausesUpdatesAutomatically: false,
      showsBackgroundLocationIndicator: true,
      foregroundService: {
        notificationTitle: 'Sharing your location',
        notificationBody: 'Command center can see your position while you respond.',
        notificationColor: '#dc2626',
      },
    });
    return true;
  } catch (e) {
    console.warn('[location] startBackground failed:', e?.message);
    return false;
  }
}

// Stop background tracking and clear the stored context.
export async function stopBackgroundLocation() {
  try {
    const started = await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK_NAME).catch(
      () => false
    );
    if (started) await Location.stopLocationUpdatesAsync(LOCATION_TASK_NAME);
  } catch (e) {
    console.warn('[location] stopBackground failed:', e?.message);
  } finally {
    try { await AsyncStorage.removeItem(BG_CONFIG_KEY); } catch (_) {}
  }
}

// A clickable Google Maps URL for a { lat, lng } location (or null).
export function mapsUrl(location) {
  if (!location) return null;
  const { lat, lng } = location;
  return `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;
}
