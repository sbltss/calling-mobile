import { useEffect, useRef, useState } from 'react';
import { AppState, DeviceEventEmitter } from 'react-native';

/**
 * Messenger-style camera handling for lock screen / backgrounding.
 *
 *  - Phone locked or app switched (NOT PiP)  → hide the local video IMMEDIATELY
 *    so the remote peer sees BLACK instead of a frozen last frame.
 *  - Phone unlocked / app foregrounded        → show the video again right away.
 *  - Picture-in-Picture (Home during a call)  → keep the camera live.
 *
 * The hide MUST be synchronous on the background event: when the screen locks,
 * Android suspends the JS thread, so a deferred timer wouldn't run until unlock
 * (leaving the peer on a frozen frame the whole time). So we disable the track
 * the instant AppState leaves 'active'. Disabling (`track.enabled = false`) keeps
 * the call connected and media flowing — the peer just sees a black frame, like
 * Messenger — rather than a dropped/"connection lost" state.
 *
 * PiP is told apart from a plain lock via the native `pipModeChanged` event from
 * MainActivity (see plugins/withAndroidPip.js). If that event never fires (older
 * build / iOS), the camera still hides on background; a PiP window would then go
 * black too, which is the safe fallback for a locked screen.
 *
 * @param localStreamRef ref holding the local MediaStream (may be null early)
 * @param options.enabled set false to disable the behavior (e.g. voice-only)
 * @param options.onCameraOffChange called with the new boolean when the local
 *   camera is hidden/shown, so the screen can tell peers (e.g. emit a socket
 *   event) to toggle a "Camera off" overlay.
 */
export function usePipCameraLifecycle(localStreamRef, { enabled = true, onCameraOffChange } = {}) {
  const [inPip, setInPip] = useState(false);
  const [cameraOff, setCameraOff] = useState(false);
  const inPipRef = useRef(false);
  const cameraOffRef = useRef(false);

  // Keep the latest callback in a ref so changing it doesn't re-subscribe the
  // AppState/PiP listeners every render.
  const onChangeRef = useRef(onCameraOffChange);
  useEffect(() => { onChangeRef.current = onCameraOffChange; });

  useEffect(() => {
    if (!enabled) return undefined;

    const setVideoEnabled = (on) => {
      const stream = localStreamRef.current;
      if (!stream) return;
      const tracks = stream.getVideoTracks();
      if (tracks.length === 0) return;
      tracks.forEach((t) => { t.enabled = on; });
      const off = !on;
      if (cameraOffRef.current === off) return; // no change — don't re-notify
      cameraOffRef.current = off;
      setCameraOff(off);
      onChangeRef.current?.(off);
    };

    const appSub = AppState.addEventListener('change', (next) => {
      if (next === 'active') {
        // Unlocked / foregrounded → show the camera again immediately.
        setVideoEnabled(true);
        return;
      }
      // Backgrounded or locked. Hide right now — unless we're in PiP, where the
      // floating window must keep showing the live feed.
      if (!inPipRef.current) setVideoEnabled(false);
    });

    const pipSub = DeviceEventEmitter.addListener('pipModeChanged', (isInPip) => {
      const on = !!isInPip;
      inPipRef.current = on;
      setInPip(on);
      if (on) {
        // Entered PiP — keep (or restore) the live feed for the floating window.
        setVideoEnabled(true);
      } else if (AppState.currentState !== 'active') {
        // Closed PiP straight to background/lock (not expanded back into the app).
        setVideoEnabled(false);
      }
    });

    return () => {
      appSub.remove();
      pipSub.remove();
    };
  }, [enabled, localStreamRef]);

  return { inPip, cameraOff };
}
