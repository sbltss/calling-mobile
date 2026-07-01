// status: idle → dashboard → ringing → connecting → in-call
import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ScrollView,
  StyleSheet,
  Vibration,
  SafeAreaView,
  Linking,
} from 'react-native';
import { RTCView } from 'react-native-webrtc';
import { io } from 'socket.io-client';
import { useWebRTC } from '../hooks/useWebRTC';
import { usePipCameraLifecycle } from '../hooks/usePipCameraLifecycle';
import CallStatusOverlay from '../components/CallStatusOverlay';
import { startCallKeepAlive, stopCallKeepAlive } from '../callKeepAlive';
import { SOCKET_URL } from '../constants';
import { mapsUrl } from '../location';

// Alert vibration pattern for incoming call
const RING_PATTERN = [400, 200, 400, 2000];

export default function AgentScreen({
  onBack,
  commandCenterId = 'default',
  defaultName = '',
  onNameChange = () => {},
  onJoinConference,
}) {
  const [status, setStatus] = useState('idle');
  const [agentName, setAgentName] = useState(defaultName);
  const [confTicket, setConfTicket] = useState('');
  const [callMode, setCallMode] = useState('voice');
  const [incomingCall, setIncomingCall] = useState(null);
  const [countdown, setCountdown] = useState(10);
  const [activeCall, setActiveCall] = useState(null);
  const [connectionState, setConnectionState] = useState('');
  const [iceState, setIceState] = useState('');
  const [remoteCameraOff, setRemoteCameraOff] = useState(false);
  const [peerStatus, setPeerStatus] = useState(null); // citizen's connection health (echoed)
  const [useVideo, setUseVideo] = useState(false); // combined video decision from the server
  const [error, setError] = useState('');

  const socketRef = useRef(null);
  const activeCallRef = useRef(null);
  const countdownRef = useRef(null);
  const isVibratingRef = useRef(false);
  const useVideoRef = useRef(false);
  const handleReconnectRef = useRef(null);

  const {
    createPeerConnection,
    getLocalStream,
    addStreamToPeer,
    ensureVideoTransceiver,
    createOffer,
    setAnswer,
    restartIce,
    addIceCandidate,
    hangup,
    localStream,
    localStreamRef,
    remoteStream,
  } = useWebRTC({
    onConnectionState: setConnectionState,
    onIceConnectionState: setIceState,
  });

  // Black out the camera (Messenger-style) when the phone is locked/backgrounded
  // during a video call; PiP keeps the live feed. Tell the citizen so their view
  // can show a "Camera off" overlay instead of a black frame.
  usePipCameraLifecycle(localStreamRef, {
    enabled: useVideo,
    onCameraOffChange: (off) =>
      socketRef.current?.emit('call:camera', { callId: activeCallRef.current?.callId, off }),
  });

  useEffect(() => { activeCallRef.current = activeCall; }, [activeCall]);

  // Keep the call alive (audio + connection) when the phone is locked, like
  // Messenger. Started while foregrounded (call connected), stopped on end/unmount.
  useEffect(() => {
    if (status !== 'in-call') return undefined;
    startCallKeepAlive({
      title: 'Emergency call',
      text: activeCall?.citizenName ? `In call with ${activeCall.citizenName}` : 'Call in progress',
      video: useVideo,
    });
    return () => stopCallKeepAlive();
  }, [status]); // eslint-disable-line react-hooks/exhaustive-deps

  const clearCountdown = useCallback(() => {
    if (countdownRef.current) {
      clearInterval(countdownRef.current);
      countdownRef.current = null;
    }
  }, []);

  // Pause vibration only (keep it pauseable so it can restart)
  const pauseVibration = useCallback(() => {
    isVibratingRef.current = false;
    Vibration.cancel();
  }, []);

  const stopVibration = useCallback(() => {
    isVibratingRef.current = false;
    Vibration.cancel();
  }, []);

  const startVibration = useCallback(() => {
    if (isVibratingRef.current) return;
    isVibratingRef.current = true;
    Vibration.vibrate(RING_PATTERN, true);
  }, []);

  const handleRegister = useCallback(() => {
    if (!agentName.trim()) return;
    setError('');

    const socket = io(SOCKET_URL, { transports: ['websocket'] });
    socketRef.current = socket;

    socket.on('agent:registered', () => setStatus('dashboard'));

    socket.on('call:ringing', ({ callId, name, emergencyType, description, joinedAt, location }) => {
      // Clear any existing countdown/vibration before starting a new ring cycle
      clearCountdown();
      pauseVibration();

      setIncomingCall({ callId, name, emergencyType, description, joinedAt, location });
      setCountdown(10);
      setStatus('ringing');
      startVibration();

      countdownRef.current = setInterval(() => {
        setCountdown((prev) => {
          if (prev <= 1) {
            clearCountdown();
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
    });

    socket.on('call:timeout', ({ callId }) => {
      setIncomingCall((cur) => {
        if (cur?.callId === callId) {
          pauseVibration();
          clearCountdown();
          setStatus('dashboard');
          return null;
        }
        return cur;
      });
    });

    socket.on('call:start-offer', async ({ callId, citizenName, useVideo: uv }) => {
      stopVibration();
      clearCountdown();
      setIncomingCall(null);
      setActiveCall({ callId, citizenName });
      // Combined decision from the server: video if EITHER side picked it.
      useVideoRef.current = !!uv;
      setUseVideo(!!uv);
      setStatus('connecting');

      createPeerConnection((candidate) => {
        socket.emit('call:ice-candidate', { callId, candidate });
      });

      const stream = await getLocalStream(callMode === 'video').catch(() => null);
      if (stream) addStreamToPeer(stream);
      // Negotiate a video m-line so we can receive the citizen's camera even
      // when ours is off (e.g. citizen chose video, we chose voice).
      if (useVideoRef.current) ensureVideoTransceiver();

      const offer = await createOffer();
      socket.emit('call:offer', { callId, offer });
    });

    socket.on('call:answer', async ({ answer }) => {
      await setAnswer(answer);
      setStatus('in-call');
    });

    // Renegotiation (ICE restart) — the citizen answered our restart offer.
    socket.on('call:renegotiate-answer', async ({ answer }) => {
      try { await setAnswer(answer); } catch (e) { console.warn(e); }
    });

    // Citizen lost ICE and is asking us (the offerer) to restart from this side.
    socket.on('call:request-restart', () => { handleReconnectRef.current?.(); });

    // Echo of the citizen's connection health (drives the peer banner).
    socket.on('call:peer-status', ({ status }) => setPeerStatus(status));

    socket.on('call:ice-candidate', ({ candidate }) => addIceCandidate(candidate));

    socket.on('call:camera', ({ off }) => setRemoteCameraOff(!!off));

    socket.on('call:ended', () => {
      hangup();
      setActiveCall(null);
      setRemoteCameraOff(false);
      setPeerStatus(null);
      useVideoRef.current = false;
      setUseVideo(false);
      setStatus('dashboard');
    });

    socket.on('error', ({ message }) => setError(message));

    socket.emit('agent:register', { name: agentName, callMode, commandCenterId });
  }, [agentName, commandCenterId, callMode, clearCountdown, pauseVibration, startVibration, stopVibration,
      createPeerConnection, getLocalStream, addStreamToPeer, ensureVideoTransceiver, createOffer, setAnswer,
      restartIce, addIceCandidate, hangup]);

  const handleAccept = useCallback(() => {
    stopVibration();
    clearCountdown();
    socketRef.current?.emit('agent:accept', { callId: incomingCall.callId });
  }, [incomingCall, stopVibration, clearCountdown]);

  const handleHangup = useCallback(() => {
    const call = activeCallRef.current;
    if (call) socketRef.current?.emit('call:hangup', { callId: call.callId });
    hangup();
    setActiveCall(null);
    setRemoteCameraOff(false);
    setPeerStatus(null);
    useVideoRef.current = false;
    setUseVideo(false);
    setStatus('dashboard');
  }, [hangup]);

  // Agent (the offerer) drives ICE restart when the link degrades. The banner
  // calls this immediately and every few seconds while degraded.
  const handleReconnect = useCallback(async () => {
    const call = activeCallRef.current;
    const socket = socketRef.current;
    if (!call || !socket) return;
    try {
      const offer = await restartIce();
      if (offer) socket.emit('call:renegotiate-offer', { callId: call.callId, offer });
    } catch (err) {
      console.warn('[connection] restartIce failed:', err);
    }
  }, [restartIce]);

  useEffect(() => { handleReconnectRef.current = handleReconnect; }, [handleReconnect]);

  // Echo our own connection health to the citizen so their banner can show it.
  const handleHealthChange = useCallback((status) => {
    const call = activeCallRef.current;
    const socket = socketRef.current;
    if (!call || !socket?.connected) return;
    socket.emit('call:peer-status', { callId: call.callId, status });
  }, []);

  const handleAutoDrop = useCallback(() => {
    console.warn('[connection] auto-dropping call after sustained loss');
    handleHangup();
  }, [handleHangup]);

  const getWaitTime = (iso) => {
    const s = Math.floor((Date.now() - new Date(iso)) / 1000);
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
  };

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      stopVibration();
      clearCountdown();
      socketRef.current?.disconnect();
    };
  }, [stopVibration, clearCountdown]);

  return (
    <SafeAreaView style={styles.safe}>
      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">

        {/* ── Header ── */}
        <View style={styles.header}>
          <TouchableOpacity onPress={onBack} style={styles.backBtn} hitSlop={8}>
            <Text style={styles.backText}>← Back</Text>
          </TouchableOpacity>
          <View style={[styles.badge, styles.badgeBlue]}>
            <Text style={styles.badgeText}>COMMAND CENTER</Text>
          </View>
          <Text style={styles.headerTitle}>Agent Dashboard</Text>
          {status !== 'idle' && (
            <Text style={styles.onlineLabel}>
              Online as <Text style={styles.bold}>{agentName}</Text> · CC <Text style={styles.bold}>{commandCenterId}</Text>
            </Text>
          )}
        </View>

        {/* ── idle (login) ── */}
        {status === 'idle' && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Agent Login</Text>

            <Text style={styles.label}>Your Name</Text>
            <TextInput
              style={styles.input}
              value={agentName}
              onChangeText={(v) => { setAgentName(v); onNameChange(v); }}
              placeholder="Enter your name"
              placeholderTextColor="#6b7280"
              onSubmitEditing={handleRegister}
              returnKeyType="done"
            />

            <Text style={styles.label}>Call Mode</Text>
            <View style={styles.radioGroup}>
              {['voice', 'video'].map((mode) => (
                <TouchableOpacity
                  key={mode}
                  style={[styles.radioBtn, callMode === mode && styles.radioBtnActive]}
                  onPress={() => setCallMode(mode)}
                  activeOpacity={0.7}
                >
                  <Text style={[styles.radioText, callMode === mode && styles.radioTextActive]}>
                    {mode === 'voice' ? 'Voice Only' : 'Voice + Video'}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            <TouchableOpacity style={[styles.btn, styles.btnPrimary]} onPress={handleRegister} activeOpacity={0.8}>
              <Text style={styles.btnText}>Go Online</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* ── dashboard ── */}
        {status === 'dashboard' && (
          <View style={styles.card}>
            {!!error && (
              <View style={styles.alertError}>
                <Text style={styles.alertText}>{error}</Text>
              </View>
            )}
            <Text style={styles.onlineDotText}>● ONLINE</Text>
            <Text style={styles.textMuted}>Waiting for incoming calls...</Text>

            <Text style={styles.label}>Join an incident conference</Text>
            <TextInput
              style={styles.input}
              value={confTicket}
              onChangeText={setConfTicket}
              placeholder="Ticket / transaction #"
              placeholderTextColor="#6b7280"
              autoCapitalize="none"
            />
            <TouchableOpacity
              style={[styles.btn, styles.btnOutline]}
              onPress={() => {
                const t = confTicket.trim();
                if (!t) { setError('Enter a ticket # to join its conference room.'); return; }
                setError('');
                onJoinConference?.(t);
              }}
              activeOpacity={0.8}
            >
              <Text style={styles.btnOutlineText}>🎙 Join Conference Room</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* ── ringing ── */}
        {status === 'ringing' && incomingCall && (
          <View style={styles.card}>
            {!!error && (
              <View style={styles.alertError}>
                <Text style={styles.alertText}>{error}</Text>
              </View>
            )}

            <View style={styles.ringingHeader}>
              <View style={[styles.badge, styles.badgeRed]}>
                <Text style={styles.badgeText}>INCOMING CALL</Text>
              </View>
              <View style={[styles.countdownCircle, countdown <= 3 && styles.countdownUrgent]}>
                <Text style={[styles.countdownNumber, countdown <= 3 && styles.countdownNumberUrgent]}>
                  {countdown}
                </Text>
              </View>
            </View>

            <Text style={styles.callerName}>{incomingCall.name}</Text>
            <Text style={styles.emergencyTypeText}>{incomingCall.emergencyType}</Text>

            {!!incomingCall.description && (
              <Text style={styles.description}>{incomingCall.description}</Text>
            )}

            {incomingCall.location ? (
              <TouchableOpacity
                onPress={() => Linking.openURL(mapsUrl(incomingCall.location))}
                activeOpacity={0.7}
              >
                <Text style={styles.locationLink}>
                  📍 {incomingCall.location.lat.toFixed(5)}, {incomingCall.location.lng.toFixed(5)}
                  {incomingCall.location.accuracy != null
                    ? ` (±${Math.round(incomingCall.location.accuracy)}m)`
                    : ''}
                </Text>
              </TouchableOpacity>
            ) : (
              <Text style={styles.locationNone}>📍 Location unavailable</Text>
            )}

            <Text style={styles.waitTime}>
              Waiting: <Text style={styles.bold}>{getWaitTime(incomingCall.joinedAt)}</Text>
            </Text>

            {/* Countdown progress bar */}
            <View style={styles.barTrack}>
              <View style={[styles.barFill, { width: `${(countdown / 10) * 100}%` }]} />
            </View>

            <TouchableOpacity style={[styles.btn, styles.btnGreen]} onPress={handleAccept} activeOpacity={0.8}>
              <Text style={styles.btnText}>Accept Call</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* ── connecting ── */}
        {status === 'connecting' && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Connecting...</Text>
            <Text style={styles.textMuted}>
              Establishing call with <Text style={styles.bold}>{activeCall?.citizenName}</Text>
            </Text>
          </View>
        )}

        {/* ── in-call ── */}
        {status === 'in-call' && (
          <View style={styles.card}>
            <View style={styles.callHeader}>
              <View style={styles.liveBadge}>
                <Text style={styles.liveBadgeText}>LIVE</Text>
              </View>
              <Text style={styles.callTitle}>{activeCall?.citizenName}</Text>
              {!!connectionState && <Text style={styles.connState}>{connectionState}</Text>}
            </View>

            {useVideo ? (
              <View style={styles.videoContainer}>
                {remoteStream && (
                  <RTCView
                    streamURL={remoteStream.toURL()}
                    style={styles.remoteVideo}
                    objectFit="cover"
                  />
                )}
                {remoteCameraOff && (
                  <View style={styles.cameraOffOverlay}>
                    <Text style={styles.cameraOffIcon}>📷</Text>
                    <Text style={styles.cameraOffText}>
                      {activeCall?.citizenName || 'Caller'}'s camera is off
                    </Text>
                  </View>
                )}
                {localStream?.getVideoTracks?.().length > 0 && (
                  <RTCView
                    streamURL={localStream.toURL()}
                    style={styles.localVideo}
                    objectFit="cover"
                    zOrder={1}
                    mirror
                  />
                )}
                <CallStatusOverlay
                  connectionState={connectionState}
                  iceState={iceState}
                  onReconnect={handleReconnect}
                  onHealthChange={handleHealthChange}
                  onAutoDrop={handleAutoDrop}
                  peerStatus={peerStatus}
                  peerLabel={activeCall?.citizenName || 'Caller'}
                />
              </View>
            ) : (
              <View style={styles.voiceIndicator}>
                <Text style={styles.voiceIcon}>🔊</Text>
                <Text style={styles.voiceText}>Voice call with {activeCall?.citizenName}</Text>
                {remoteStream && (
                  <RTCView streamURL={remoteStream.toURL()} style={styles.hiddenView} />
                )}
                <CallStatusOverlay
                  connectionState={connectionState}
                  iceState={iceState}
                  onReconnect={handleReconnect}
                  onHealthChange={handleHealthChange}
                  onAutoDrop={handleAutoDrop}
                  peerStatus={peerStatus}
                  peerLabel={activeCall?.citizenName || 'Caller'}
                />
              </View>
            )}

            <TouchableOpacity style={[styles.btn, styles.btnRed]} onPress={handleHangup} activeOpacity={0.8}>
              <Text style={styles.btnText}>End Call</Text>
            </TouchableOpacity>
          </View>
        )}

      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#0a0a0f' },
  scroll: { padding: 16, paddingBottom: 48 },

  // Header
  header: { alignItems: 'center', marginBottom: 20 },
  backBtn: { alignSelf: 'flex-start', marginBottom: 12, padding: 4 },
  backText: { color: '#9ca3af', fontSize: 14 },
  badge: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 6, marginBottom: 8 },
  badgeBlue: { backgroundColor: '#1d4ed8' },
  badgeRed: { backgroundColor: '#dc2626' },
  badgeText: { color: '#fff', fontSize: 11, fontWeight: '700', letterSpacing: 1 },
  headerTitle: { fontSize: 22, fontWeight: '700', color: '#f9fafb', textAlign: 'center' },
  onlineLabel: { fontSize: 13, color: '#22c55e', marginTop: 4 },
  bold: { fontWeight: '700', color: '#e5e7eb' },

  // Card
  card: { backgroundColor: '#111827', borderRadius: 16, padding: 20, gap: 12 },
  cardTitle: { fontSize: 18, fontWeight: '700', color: '#f9fafb' },

  // Alert
  alertError: { backgroundColor: '#450a0a', borderRadius: 8, padding: 12 },
  alertText: { color: '#fca5a5', fontSize: 13 },

  // Form
  label: { fontSize: 13, color: '#9ca3af', fontWeight: '600' },
  input: {
    backgroundColor: '#1f2937',
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    color: '#e5e7eb',
    fontSize: 15,
    borderWidth: 1,
    borderColor: '#374151',
  },

  // Radio buttons
  radioGroup: { flexDirection: 'row', gap: 10 },
  radioBtn: {
    flex: 1,
    paddingVertical: 11,
    borderRadius: 8,
    alignItems: 'center',
    backgroundColor: '#1f2937',
    borderWidth: 1,
    borderColor: '#374151',
  },
  radioBtnActive: { borderColor: '#3b82f6', backgroundColor: '#1e3a5f' },
  radioText: { color: '#9ca3af', fontSize: 13, fontWeight: '600' },
  radioTextActive: { color: '#60a5fa' },

  // Buttons
  btn: { paddingVertical: 15, borderRadius: 12, alignItems: 'center', marginTop: 4 },
  btnPrimary: { backgroundColor: '#2563eb' },
  btnRed: { backgroundColor: '#dc2626' },
  btnGreen: { backgroundColor: '#16a34a' },
  btnOutline: { borderWidth: 1, borderColor: '#374151' },
  btnText: { color: '#fff', fontSize: 16, fontWeight: '700' },
  btnOutlineText: { color: '#9ca3af', fontSize: 15, fontWeight: '700' },

  // Dashboard
  onlineDotText: { color: '#22c55e', fontSize: 14, fontWeight: '700' },
  textMuted: { fontSize: 14, color: '#6b7280', lineHeight: 22 },

  // Ringing
  ringingHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  countdownCircle: {
    width: 56,
    height: 56,
    borderRadius: 28,
    borderWidth: 3,
    borderColor: '#3b82f6',
    alignItems: 'center',
    justifyContent: 'center',
  },
  countdownUrgent: { borderColor: '#dc2626' },
  countdownNumber: { fontSize: 22, fontWeight: '800', color: '#f9fafb' },
  countdownNumberUrgent: { color: '#fca5a5' },
  callerName: { fontSize: 24, fontWeight: '700', color: '#f9fafb' },
  emergencyTypeText: { fontSize: 14, color: '#f97316', fontWeight: '600' },
  description: { fontSize: 13, color: '#9ca3af', lineHeight: 20 },
  locationLink: { fontSize: 13, color: '#60a5fa', textDecorationLine: 'underline' },
  locationNone: { fontSize: 13, color: '#6b7280' },
  waitTime: { fontSize: 13, color: '#6b7280' },

  // Progress bar
  barTrack: { height: 5, backgroundColor: '#1f2937', borderRadius: 3, overflow: 'hidden' },
  barFill: { height: '100%', backgroundColor: '#3b82f6', borderRadius: 3 },

  // In-call
  callHeader: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
  liveBadge: { backgroundColor: '#dc2626', paddingHorizontal: 8, paddingVertical: 3, borderRadius: 4 },
  liveBadgeText: { color: '#fff', fontSize: 11, fontWeight: '700' },
  callTitle: { fontSize: 16, fontWeight: '700', color: '#f9fafb', flex: 1 },
  connState: { fontSize: 12, color: '#6b7280' },

  // Video
  videoContainer: { height: 300, borderRadius: 12, overflow: 'hidden', backgroundColor: '#000' },
  remoteVideo: { flex: 1 },
  cameraOffOverlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: '#0a0a0f',
  },
  cameraOffIcon: { fontSize: 34, opacity: 0.5 },
  cameraOffText: { color: '#9ca3af', fontSize: 14, fontWeight: '600' },
  localVideo: {
    position: 'absolute',
    bottom: 10,
    right: 10,
    width: 90,
    height: 130,
    borderRadius: 8,
    borderWidth: 2,
    borderColor: '#374151',
    backgroundColor: '#000',
  },

  // Voice
  voiceIndicator: {
    alignItems: 'center',
    paddingVertical: 36,
    backgroundColor: '#1f2937',
    borderRadius: 12,
    gap: 10,
  },
  voiceIcon: { fontSize: 40 },
  voiceText: { color: '#9ca3af', fontSize: 14 },
  hiddenView: { width: 1, height: 1, opacity: 0 },
});
