import { NativeModules, Platform, PermissionsAndroid } from 'react-native';

// Native bridge to the Android call keep-alive foreground service
// (see mobile/plugins/withCallKeepAlive.js). Absent on iOS / Expo Go.
const Native = NativeModules.CallKeepAlive;

// Android 13+ needs the POST_NOTIFICATIONS runtime permission for the ongoing
// notification to be visible. The service still runs if it's denied, but a
// foreground service should surface its notification, so we ask once.
async function ensureNotifPermission() {
  if (Platform.OS !== 'android' || Platform.Version < 33) return;
  try {
    await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
  } catch (_) {
    // best-effort
  }
}

/**
 * Start the foreground service that keeps the call (audio + Socket.IO) alive
 * while the phone is locked / backgrounded. Call this when a call becomes
 * active — while the app is still in the foreground — so Android allows the
 * foreground-service start. No-op on iOS / when the native module is missing.
 */
export async function startCallKeepAlive({ title, text, video = false } = {}) {
  if (Platform.OS !== 'android' || !Native?.start) return;
  await ensureNotifPermission();
  try {
    Native.start({
      title: title || 'Ongoing call',
      text: text || 'Tap to return to the call',
      video: !!video,
    });
  } catch (e) {
    console.warn('[callKeepAlive] start failed:', e?.message);
  }
}

/** Stop the keep-alive service. Safe to call even if it was never started. */
export function stopCallKeepAlive() {
  if (Platform.OS !== 'android' || !Native?.stop) return;
  try {
    Native.stop();
  } catch (e) {
    console.warn('[callKeepAlive] stop failed:', e?.message);
  }
}
