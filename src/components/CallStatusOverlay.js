import React, { useEffect, useRef, useState } from 'react';
import { View, Text, ActivityIndicator, StyleSheet } from 'react-native';

const AUTO_DROP_SECONDS = 25;
const RECONNECT_INTERVAL_MS = 4000; // try ICE-restart every 4s while degraded

// Collapse connectionState + iceConnectionState into one health signal. The
// earliest negative signal wins. (No navigator.onLine on RN, so no 'offline'.)
function deriveHealth(connectionState, iceState) {
  if (connectionState === 'failed' || iceState === 'failed') return 'failed';
  if (connectionState === 'disconnected' || iceState === 'disconnected') return 'unstable';
  if (
    connectionState === 'connected' ||
    iceState === 'connected' ||
    iceState === 'completed'
  ) return 'connected';
  if (!connectionState && !iceState) return 'idle';
  return 'connecting';
}

/**
 * Full-bleed status overlay for the 1:1 call media area. Renders nothing while
 * the link is healthy; when EITHER end's connection degrades it covers the call
 * with a "Reconnecting…" spinner or a "No signal" notice. Mount it as the last
 * child of the media container (videoContainer / voiceIndicator) so it overlays.
 *
 * It also DRIVES recovery (mirrors the web CallStatusOverlay):
 *  - onReconnect:    fired immediately + every 4s while OUR link is degraded.
 *  - onHealthChange: fired when our health changes, so the screen can echo it.
 *  - onAutoDrop:     fired once if our link stays degraded for ~25s.
 * peerStatus is the far end's health (echoed over the socket) so the overlay
 * also appears when the OTHER party (caller or receiver) drops.
 */
export default function CallStatusOverlay({
  connectionState,
  iceState,
  peerStatus,
  peerLabel = 'Other party',
  onReconnect,
  onHealthChange,
  onAutoDrop,
}) {
  const [countdown, setCountdown] = useState(null);

  const tickRef = useRef(null);
  const retryRef = useRef(null);
  const droppedRef = useRef(false);
  const lastHealthRef = useRef(null);

  const health = deriveHealth(connectionState, iceState);
  const localDegraded = health === 'unstable' || health === 'failed';
  const peerDegraded =
    peerStatus === 'unstable' || peerStatus === 'failed' || peerStatus === 'offline';

  // Echo our health to the peer whenever it changes.
  useEffect(() => {
    if (lastHealthRef.current !== health) {
      lastHealthRef.current = health;
      onHealthChange?.(health);
    }
  }, [health, onHealthChange]);

  // Drive recovery while OUR link is degraded: retry on an interval + run the
  // auto-drop countdown. (We only auto-drop on our own loss, not the peer's.)
  useEffect(() => {
    const stop = () => {
      if (tickRef.current) { clearInterval(tickRef.current); tickRef.current = null; }
      if (retryRef.current) { clearInterval(retryRef.current); retryRef.current = null; }
      setCountdown(null);
    };

    if (health === 'connected') {
      droppedRef.current = false;
      stop();
      return undefined;
    }

    if (localDegraded) {
      if (tickRef.current) return undefined; // already counting
      droppedRef.current = false;
      setCountdown(AUTO_DROP_SECONDS);

      if (onReconnect) {
        try { onReconnect(); } catch {}
        retryRef.current = setInterval(() => {
          try { onReconnect(); } catch {}
        }, RECONNECT_INTERVAL_MS);
      }

      tickRef.current = setInterval(() => {
        setCountdown((prev) => {
          if (prev === null) return null;
          if (prev <= 1) {
            if (tickRef.current) { clearInterval(tickRef.current); tickRef.current = null; }
            if (retryRef.current) { clearInterval(retryRef.current); retryRef.current = null; }
            if (!droppedRef.current) {
              droppedRef.current = true;
              onAutoDrop?.();
            }
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
      return undefined;
    }

    // 'connecting' / 'idle' — no countdown
    stop();
    return stop;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [health]);

  useEffect(() => () => {
    if (tickRef.current) clearInterval(tickRef.current);
    if (retryRef.current) clearInterval(retryRef.current);
  }, []);

  if (!localDegraded && !peerDegraded) return null;

  // "No signal" when fully lost (ours or the peer's); otherwise "Reconnecting…".
  const lost =
    health === 'failed' ||
    (!localDegraded && (peerStatus === 'failed' || peerStatus === 'offline'));
  const title = lost ? 'No signal' : 'Reconnecting…';

  let subtitle;
  if (localDegraded) {
    subtitle = lost
      ? 'Connection lost — trying to reconnect'
      : 'Trying to restore your connection';
  } else {
    subtitle = (peerStatus === 'failed' || peerStatus === 'offline')
      ? `${peerLabel} lost connection — they may have dropped`
      : `${peerLabel}'s connection is unstable`;
  }

  return (
    <View style={styles.overlay}>
      {lost ? (
        <View style={styles.noSignal}>
          <Text style={styles.noSignalBars}>📶</Text>
          <Text style={styles.noSignalX}>✕</Text>
        </View>
      ) : (
        <ActivityIndicator size="large" color="#ffffff" />
      )}
      <Text style={styles.title}>{title}</Text>
      <Text style={styles.subtitle}>{subtitle}</Text>
      {localDegraded && countdown !== null && (
        <Text style={styles.countdown}>{countdown}s remaining</Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 5,
    elevation: 5,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 20,
    backgroundColor: 'rgba(10,10,15,0.74)',
  },
  noSignal: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  noSignalBars: { fontSize: 36, opacity: 0.5 },
  noSignalX: { position: 'absolute', right: 0, bottom: 2, fontSize: 20, fontWeight: '800', color: '#f87171' },
  title: { fontSize: 19, fontWeight: '800', color: '#f9fafb', textAlign: 'center' },
  subtitle: { fontSize: 13, color: '#e5e7eb', opacity: 0.85, textAlign: 'center' },
  countdown: { fontSize: 12, color: '#cbd5e1', opacity: 0.7, marginTop: 2 },
});
