// status: idle → registered → ringing → waiting → connecting → in-call → ended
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
  Platform,
  ActivityIndicator,
} from 'react-native';
import { Picker } from '@react-native-picker/picker';
import { RTCView } from 'react-native-webrtc';
import { io } from 'socket.io-client';
import { useWebRTC } from '../hooks/useWebRTC';
import { usePipCameraLifecycle } from '../hooks/usePipCameraLifecycle';
import CallStatusOverlay from '../components/CallStatusOverlay';
import { startCallKeepAlive, stopCallKeepAlive } from '../callKeepAlive';
import { SOCKET_URL, EMERGENCY_TYPES } from '../constants';
import { getDeviceLocation } from '../location';

// Ring pattern: 500ms on, 300ms off, 500ms on, 3000ms off — repeat
const RING_PATTERN = [500, 300, 500, 3000];

export default function CitizenScreen({ onBack, commandCenterId = 'default' }) {
  const [status, setStatus] = useState('idle');
  const [form, setForm] = useState({
    name: '',
    emergencyType: EMERGENCY_TYPES[0],
    description: '',
  });
  const [callMode, setCallMode] = useState('voice');
  const [queuePosition, setQueuePosition] = useState(null);
  const [agentName, setAgentName] = useState('');
  const [callId, setCallId] = useState(null);
  const [connectionState, setConnectionState] = useState('');
  const [iceState, setIceState] = useState('');
  const [remoteCameraOff, setRemoteCameraOff] = useState(false);
  const [peerStatus, setPeerStatus] = useState(null); // agent's connection health (echoed)
  const [useVideo, setUseVideo] = useState(false); // combined video decision from the server
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const socketRef = useRef(null);
  const callIdRef = useRef(null);
  const useVideoRef = useRef(false);
  const isVibratingRef = useRef(false);
  const submittingRef = useRef(false);

  const {
    createPeerConnection,
    getLocalStream,
    addStreamToPeer,
    ensureVideoTransceiver,
    createAnswer,
    applyRemoteOffer,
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
  // during a video call; PiP keeps the live feed. Tell the agent so their view
  // can show a "Camera off" overlay instead of a black frame.
  usePipCameraLifecycle(localStreamRef, {
    enabled: useVideo,
    onCameraOffChange: (off) =>
      socketRef.current?.emit('call:camera', { callId: callIdRef.current, off }),
  });

  // Keep a ref in sync so socket callbacks always see the latest callId
  useEffect(() => { callIdRef.current = callId; }, [callId]);

  // Keep the call alive (audio + connection) when the phone is locked, like
  // Messenger. Start the foreground service while the app is foregrounded (call
  // just connected); stop it when the call ends or the screen unmounts.
  useEffect(() => {
    if (status !== 'in-call') return undefined;
    startCallKeepAlive({
      title: 'Emergency call',
      text: agentName ? `In call with ${agentName}` : 'Call in progress',
      video: useVideo,
    });
    return () => stopCallKeepAlive();
  }, [status]); // eslint-disable-line react-hooks/exhaustive-deps

  const startVibration = useCallback(() => {
    if (isVibratingRef.current) return;
    isVibratingRef.current = true;
    Vibration.vibrate(RING_PATTERN, true);
  }, []);

  const stopVibration = useCallback(() => {
    isVibratingRef.current = false;
    Vibration.cancel();
  }, []);

  const handleJoin = useCallback(async () => {
    // Guard against double-submits: awaiting location + socket connect opens a
    // window where rapid taps would each enqueue a separate call. The ref blocks
    // re-entry synchronously (state updates are async).
    if (submittingRef.current) return;
    if (!form.name.trim()) { setError('Please enter your name.'); return; }
    submittingRef.current = true;
    setSubmitting(true);
    setError('');

    // Grab the caller's location (best-effort — never blocks the call).
    const location = await getDeviceLocation();

    const socket = io(SOCKET_URL, { transports: ['websocket'] });
    socketRef.current = socket;

    socket.on('citizen:registered', ({ callId: id, position }) => {
      submittingRef.current = false;
      setSubmitting(false);
      setCallId(id);
      setQueuePosition(position);
      setStatus('registered');
      startVibration();
    });

    socket.on('connect_error', () => {
      if (submittingRef.current) {
        submittingRef.current = false;
        setSubmitting(false);
        setError('Could not reach the server. Please try again.');
        socket.disconnect();
        socketRef.current = null;
      }
    });

    socket.on('citizen:position', ({ position }) => setQueuePosition(position));

    socket.on('citizen:ringing', ({ agentName: name }) => {
      setAgentName(name);
      setStatus('ringing');
    });

    socket.on('citizen:waiting', () => setStatus('waiting'));

    // Agent dropped mid-call — the server re-queues us and rings the next
    // available agent. Tear down the dead WebRTC link and show the wait screen.
    socket.on('citizen:reconnecting', () => {
      hangup();
      stopVibration();
      setAgentName('');
      setConnectionState('');
      setIceState('');
      setQueuePosition(null);
      setPeerStatus(null);
      setRemoteCameraOff(false);
      useVideoRef.current = false;
      setUseVideo(false);
      setStatus('waiting');
    });

    socket.on('call:incoming', ({ agentName: name, useVideo: uv }) => {
      stopVibration();
      setAgentName(name);
      // Combined decision from the server: video if EITHER side picked it.
      useVideoRef.current = !!uv;
      setUseVideo(!!uv);
      setStatus('connecting');
    });

    socket.on('call:offer', async ({ callId: id, offer }) => {
      createPeerConnection((candidate) => {
        socket.emit('call:ice-candidate', { callId: id, candidate });
      });
      const stream = await getLocalStream(useVideoRef.current).catch(() => null);
      if (stream) addStreamToPeer(stream);
      // Negotiate a video m-line so we can receive the agent's camera even when
      // ours is off (e.g. agent chose video, we chose voice).
      if (useVideoRef.current) ensureVideoTransceiver();
      const answer = await createAnswer(offer);
      socket.emit('call:answer', { callId: id, answer });
      setStatus('in-call');
    });

    socket.on('call:ice-candidate', ({ candidate }) => addIceCandidate(candidate));

    socket.on('call:camera', ({ off }) => setRemoteCameraOff(!!off));

    // Echo of the agent's connection health (drives the peer banner).
    socket.on('call:peer-status', ({ status }) => setPeerStatus(status));

    // Mid-call renegotiation (ICE restart) driven by the agent (the offerer).
    socket.on('call:renegotiate-offer', async ({ callId: id, offer }) => {
      try {
        const answer = await applyRemoteOffer(offer);
        if (answer) socket.emit('call:renegotiate-answer', { callId: id, answer });
      } catch (err) {
        console.warn('[connection] renegotiate failed:', err);
      }
    });

    socket.on('call:ended', () => {
      hangup();
      setStatus('ended');
    });

    socket.on('error', ({ message }) => {
      submittingRef.current = false;
      setSubmitting(false);
      setError(message);
    });

    socket.emit('citizen:register', { ...form, callMode, location, commandCenterId });
  }, [form, callMode, commandCenterId, startVibration, stopVibration, createPeerConnection, getLocalStream, addStreamToPeer, ensureVideoTransceiver, createAnswer, applyRemoteOffer, addIceCandidate, hangup]);

  const handleHangup = useCallback(() => {
    const id = callIdRef.current;
    if (id && socketRef.current) {
      socketRef.current.emit('call:hangup', { callId: id });
    }
    hangup();
    setStatus('ended');
  }, [hangup]);

  // The citizen is the answerer, so it can't run an ICE restart itself — ask
  // the agent (the offerer) to drive one from their end.
  const handleReconnect = useCallback(() => {
    const id = callIdRef.current;
    if (id && socketRef.current?.connected) {
      socketRef.current.emit('call:request-restart', { callId: id });
    }
  }, []);

  // Echo our own connection health to the agent so their banner can show it.
  const handleHealthChange = useCallback((status) => {
    const id = callIdRef.current;
    if (id && socketRef.current?.connected) {
      socketRef.current.emit('call:peer-status', { callId: id, status });
    }
  }, []);

  const handleAutoDrop = useCallback(() => {
    console.warn('[connection] auto-dropping call after sustained loss');
    handleHangup();
  }, [handleHangup]);

  const handleReset = useCallback(() => {
    stopVibration();
    socketRef.current?.disconnect();
    socketRef.current = null;
    submittingRef.current = false;
    setSubmitting(false);
    setStatus('idle');
    setCallId(null);
    setQueuePosition(null);
    setAgentName('');
    setError('');
    setConnectionState('');
    setIceState('');
    setRemoteCameraOff(false);
    setPeerStatus(null);
    useVideoRef.current = false;
    setUseVideo(false);
  }, [stopVibration]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      stopVibration();
      socketRef.current?.disconnect();
    };
  }, [stopVibration]);

  return (
    <SafeAreaView style={styles.safe}>
      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">

        {/* ── Header ── */}
        <View style={styles.header}>
          <TouchableOpacity onPress={onBack} style={styles.backBtn} hitSlop={8}>
            <Text style={styles.backText}>← Back</Text>
          </TouchableOpacity>
          <View style={[styles.badge, styles.badgeRed]}>
            <Text style={styles.badgeText}>EMERGENCY</Text>
          </View>
          <Text style={styles.headerTitle}>Emergency Call Center</Text>
          <Text style={styles.headerSub}>Connect with an emergency response agent</Text>
        </View>

        {/* ── idle ── */}
        {status === 'idle' && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Report an Emergency</Text>

            {!!error && (
              <View style={styles.alertError}>
                <Text style={styles.alertText}>{error}</Text>
              </View>
            )}

            <Text style={styles.label}>Your Name *</Text>
            <TextInput
              style={styles.input}
              value={form.name}
              onChangeText={(v) => setForm((f) => ({ ...f, name: v }))}
              placeholder="Enter your full name"
              placeholderTextColor="#6b7280"
            />

            <Text style={styles.label}>Emergency Type</Text>
            <View style={styles.pickerWrapper}>
              <Picker
                selectedValue={form.emergencyType}
                onValueChange={(v) => setForm((f) => ({ ...f, emergencyType: v }))}
                style={styles.picker}
                dropdownIconColor="#9ca3af"
              >
                {EMERGENCY_TYPES.map((t) => (
                  <Picker.Item key={t} label={t} value={t} color={Platform.OS === 'ios' ? '#e5e7eb' : '#e5e7eb'} />
                ))}
              </Picker>
            </View>

            <Text style={styles.label}>Brief Description</Text>
            <TextInput
              style={[styles.input, styles.textarea]}
              value={form.description}
              onChangeText={(v) => setForm((f) => ({ ...f, description: v }))}
              placeholder="Describe your situation briefly..."
              placeholderTextColor="#6b7280"
              multiline
              numberOfLines={3}
              textAlignVertical="top"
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

            <TouchableOpacity
              style={[styles.btn, styles.btnRed, submitting && styles.btnDisabled]}
              onPress={handleJoin}
              activeOpacity={0.8}
              disabled={submitting}
            >
              {submitting ? (
                <View style={styles.btnLoading}>
                  <ActivityIndicator color="#fff" size="small" />
                  <Text style={styles.btnText}>Connecting…</Text>
                </View>
              ) : (
                <Text style={styles.btnText}>Call Emergency Services</Text>
              )}
            </TouchableOpacity>
          </View>
        )}

        {/* ── registered (in queue) ── */}
        {status === 'registered' && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>You are in the queue</Text>
            <View style={styles.positionBox}>
              <Text style={styles.positionNumber}>{queuePosition}</Text>
              <Text style={styles.positionLabel}>your place in line</Text>
            </View>
            {queuePosition === 1
              ? <Text style={styles.textGreen}>You're next — an agent will connect momentarily.</Text>
              : <Text style={styles.textMuted}>An agent will connect with you shortly. Stay on the line.</Text>
            }
            <Text style={styles.emergencyType}>
              Emergency: <Text style={styles.bold}>{form.emergencyType}</Text>
            </Text>
            <TouchableOpacity style={[styles.btn, styles.btnOutline]} onPress={handleReset} activeOpacity={0.7}>
              <Text style={styles.btnOutlineText}>Cancel</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* ── ringing ── */}
        {status === 'ringing' && (
          <View style={styles.card}>
            <Text style={styles.ringingTitle}>Ringing...</Text>
            <Text style={styles.ringingAgent}>{agentName}</Text>
            <Text style={styles.textMuted}>Waiting for the agent to accept your call</Text>
            <Text style={styles.emergencyType}>
              Emergency: <Text style={styles.bold}>{form.emergencyType}</Text>
            </Text>
            <TouchableOpacity style={[styles.btn, styles.btnOutline]} onPress={handleReset} activeOpacity={0.7}>
              <Text style={styles.btnOutlineText}>Cancel</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* ── waiting (priority hold — no queue position) ── */}
        {status === 'waiting' && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Waiting for an Available Agent</Text>
            <Text style={styles.textMuted}>
              All agents are currently busy. You will be connected as soon as one becomes available — please stay on the line.
            </Text>
            <Text style={styles.emergencyType}>
              Emergency: <Text style={styles.bold}>{form.emergencyType}</Text>
            </Text>
            <TouchableOpacity style={[styles.btn, styles.btnOutline]} onPress={handleReset} activeOpacity={0.7}>
              <Text style={styles.btnOutlineText}>Cancel</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* ── connecting ── */}
        {status === 'connecting' && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Agent Connected!</Text>
            <Text style={styles.agentFoundName}>{agentName}</Text>
            <Text style={styles.textMuted}>Establishing secure call...</Text>
          </View>
        )}

        {/* ── in-call ── */}
        {status === 'in-call' && (
          <View style={styles.card}>
            <View style={styles.callHeader}>
              <View style={styles.liveBadge}>
                <Text style={styles.liveBadgeText}>LIVE</Text>
              </View>
              <Text style={styles.callTitle}>In call with {agentName}</Text>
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
                    <Text style={styles.cameraOffText}>{agentName || 'Agent'}'s camera is off</Text>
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
                  peerLabel={agentName || 'Agent'}
                />
              </View>
            ) : (
              <View style={styles.voiceIndicator}>
                <Text style={styles.voiceIcon}>🔊</Text>
                <Text style={styles.voiceText}>Voice call in progress</Text>
                {/* Remote audio plays automatically via the WebRTC track */}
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
                  peerLabel={agentName || 'Agent'}
                />
              </View>
            )}

            <TouchableOpacity style={[styles.btn, styles.btnRed]} onPress={handleHangup} activeOpacity={0.8}>
              <Text style={styles.btnText}>Hang Up</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* ── ended ── */}
        {status === 'ended' && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Call Ended</Text>
            <Text style={styles.textMuted}>Thank you. Help is on the way.</Text>
            <TouchableOpacity style={[styles.btn, styles.btnPrimary]} onPress={handleReset} activeOpacity={0.8}>
              <Text style={styles.btnText}>New Call</Text>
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
  badgeRed: { backgroundColor: '#dc2626' },
  badgeText: { color: '#fff', fontSize: 11, fontWeight: '700', letterSpacing: 1 },
  headerTitle: { fontSize: 22, fontWeight: '700', color: '#f9fafb', textAlign: 'center' },
  headerSub: { fontSize: 13, color: '#9ca3af', textAlign: 'center', marginTop: 4 },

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
  textarea: { minHeight: 80 },
  pickerWrapper: {
    backgroundColor: '#1f2937',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#374151',
    overflow: 'hidden',
  },
  picker: { color: '#e5e7eb', height: 52 },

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
  btnDisabled: { opacity: 0.65 },
  btnLoading: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  btnRed: { backgroundColor: '#dc2626' },
  btnPrimary: { backgroundColor: '#2563eb' },
  btnOutline: { borderWidth: 1, borderColor: '#374151' },
  btnText: { color: '#fff', fontSize: 16, fontWeight: '700' },
  btnOutlineText: { color: '#9ca3af', fontSize: 15, fontWeight: '600' },

  // Queue position
  positionBox: { alignItems: 'center', paddingVertical: 16 },
  positionNumber: { fontSize: 72, fontWeight: '800', color: '#3b82f6', lineHeight: 80 },
  positionLabel: { fontSize: 13, color: '#9ca3af', marginTop: 4 },

  // Status text
  textMuted: { fontSize: 14, color: '#6b7280', lineHeight: 22 },
  textGreen: { fontSize: 14, color: '#22c55e', lineHeight: 22 },
  emergencyType: { fontSize: 13, color: '#9ca3af' },
  bold: { fontWeight: '700', color: '#e5e7eb' },

  // Ringing
  ringingTitle: { fontSize: 26, fontWeight: '700', color: '#f9fafb', textAlign: 'center' },
  ringingAgent: { fontSize: 18, color: '#60a5fa', textAlign: 'center', fontWeight: '600' },

  // Connecting
  agentFoundName: { fontSize: 22, color: '#60a5fa', fontWeight: '700', textAlign: 'center' },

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
