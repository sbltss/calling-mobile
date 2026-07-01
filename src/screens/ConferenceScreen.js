// stage: 'role' → 'ticket' → 'in-room'
import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ScrollView,
  StyleSheet,
  SafeAreaView,
  ActivityIndicator,
} from 'react-native';
import {
  RTCPeerConnection,
  RTCSessionDescription,
  RTCIceCandidate,
  RTCView,
  mediaDevices,
} from 'react-native-webrtc';
import { io } from 'socket.io-client';
import {
  ExpoSpeechRecognitionModule,
  useSpeechRecognitionEvent
} from 'expo-speech-recognition';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { SOCKET_URL, ICE_SERVERS, SERVER_URL } from '../constants';
import {
  getDeviceLocation,
  getResponderKey,
  startBackgroundLocation,
  stopBackgroundLocation,
} from '../location';
import { flushQueue } from '../offlineQueue';
import { usePipCameraLifecycle } from '../hooks/usePipCameraLifecycle';
import { startCallKeepAlive, stopCallKeepAlive } from '../callKeepAlive';

// Matches the web conference role picker. Agents join a conference from the
// agent dashboard's "Join Conference Room" button (preset role), not here.
const ROLES = ['Department', 'Responder'];

// Text color for a connection-state log line.
const connLevelStyle = (level) =>
  level === 'disconnected' ? { color: '#fca5a5' }
  : level === 'reconnected' ? { color: '#6ee7b7' }
  : { color: '#fbbf24' };

// Derive a per-participant connection badge. Driven primarily by this viewer's
// own ICE state to that peer (iceState) — that flips within a few SECONDS of a
// real drop, so the badge updates in real time, long before the socket times
// out. The server-authoritative 'lost' status (and pc.connectionState) confirm
// it. icon: 'spinner' (connecting/reconnecting) | 'nosignal' (lost) | 'dot' (ok).
function peerConnBadge(peer) {
  const ice = peer?.iceState;
  const pc = peer?.pcState;
  if (peer?.status === 'lost' || ice === 'failed' || ice === 'closed' || pc === 'failed')
    return { tone: 'lost', text: 'Connection lost', icon: 'nosignal' };
  if (ice === 'disconnected' || pc === 'disconnected')
    return { tone: 'warn', text: 'Reconnecting…', icon: 'spinner' };
  if (ice === 'connected' || ice === 'completed' || pc === 'connected')
    return { tone: 'ok', text: 'Connected', icon: 'dot' };
  return { tone: 'warn', text: 'Connecting…', icon: 'spinner' };
}

export default function ConferenceScreen({
  onBack,
  commandCenterId = 'default',
  initialRole = null,
  initialTicket = '',
  initialName = '',
}) {
  useSpeechRecognitionEvent("languagedetection", (event) => {
    console.log("Language detected:", event.detectedLanguage); // e.g. "en-us"
    console.log("Confidence:", event.confidence); // A value between 0.0 and 1.0
    console.log("Top locale alternatives:", event.topLocaleAlternatives); // e.g. ["en-au", "en-gb"]
  });
  // Preset (e.g. an Agent launched from the dashboard's "Join Conference Room")
  // skips role + ticket entry and goes straight to joining.
  const [stage, setStage] = useState(initialRole && initialTicket ? 'joining' : 'role');
  const [role, setRole] = useState(initialRole || null);
  const [name, setName] = useState(initialName || '');
  const [ticket, setTicket] = useState(initialTicket || '');
  const [error, setError] = useState('');
  const [peers, setPeers] = useState([]); // [{ socketId, role, name, talking }]
  const [logs, setLogs] = useState([]); // [{ id, role, name, text, ts }]
  const [sttStatus, setSttStatus] = useState('idle');
  // 'idle' | 'listening' | 'denied' | 'error:<msg>'
  const [ptt, setPtt] = useState(false);
  const [connected, setConnected] = useState(false);
  const [connState, setConnState] = useState('connecting'); // connecting|connected|reconnecting|disconnected
  const [showReconnected, setShowReconnected] = useState(false);

  const socketRef = useRef(null);
  const localStreamRef = useRef(null);
  const [localStream, setLocalStream] = useState(null);
  const [remoteStreams, setRemoteStreams] = useState({}); // socketId -> MediaStream
  const transcriptBufferRef = useRef('');
  const flushTimeoutRef = useRef(null);
  const peerConnsRef = useRef(new Map()); // socketId -> RTCPeerConnection
  const selfIdRef = useRef(null);
  const pttRef = useRef(false);
  const droppedRef = useRef(false);           // a non-intentional disconnect happened
  const intentionalCloseRef = useRef(false);  // tearing the socket down on purpose
  const reconnectingLoggedRef = useRef(false);
  const reconnectedTimerRef = useRef(null);
  const inRoomTicketRef = useRef('');         // ticket we're currently in (for auto-rejoin)
  const joiningRef = useRef(false);           // a conference:join is in flight
  const rejoinRef = useRef(null);             // latest rejoinCurrentRoom (avoids stale closure)
  const peersRef = useRef([]);                // latest peers (for logging from PC callbacks)
  const peerConnLevelRef = useRef(new Map()); // socketId -> last logged media-link level
  const logPeerConnRef = useRef(null);        // latest logPeerConn (read from PC callbacks)
  const clientIdRef = useRef(null);           // stable per-device id (survives reconnects)
  const lastHealthRef = useRef(new Map());    // socketId -> last peer-health we reported
  const isResponder = role === 'Responder';

  useEffect(() => { peersRef.current = peers; }, [peers]);

  // ── Local media ──────────────────────────────────────────────────────────
  // Responders publish audio + video. Others publish audio only (still receive video).
  const getMedia = useCallback(async () => {
    if (localStreamRef.current) return localStreamRef.current;
    const wantsVideo = role === 'Responder';
    let stream;
    try {
      stream = await mediaDevices.getUserMedia({
        audio: true,
        video: wantsVideo ? { facingMode: 'environment' } : false,
      });
    } catch (e) {
      if (wantsVideo) {
        console.warn('Camera denied, falling back to audio-only:', e);
        stream = await mediaDevices.getUserMedia({ audio: true, video: false });
      } else {
        throw e;
      }
    }
    // start muted; PTT toggles
    stream.getAudioTracks().forEach((t) => (t.enabled = false));
    localStreamRef.current = stream;
    setLocalStream(stream);
    return stream;
  }, [role]);

  // ── Peer connection ──────────────────────────────────────────────────────
  const createPc = useCallback((remoteId) => {
    // One connection per peer: close any existing one first so a signal and an
    // auto-rejoin racing during reconnection can't leave a duplicate behind.
    const existing = peerConnsRef.current.get(remoteId);
    if (existing) { try { existing.close(); } catch {} }
    const pc = new RTCPeerConnection(ICE_SERVERS);
    peerConnsRef.current.set(remoteId, pc);

    const stream = localStreamRef.current;
    if (stream) {
      stream.getTracks().forEach((t) => pc.addTrack(t, stream));
    }
    // Ensure we can RECEIVE video even if we don't send any
    if (!stream || stream.getVideoTracks().length === 0) {
      try { pc.addTransceiver('video', { direction: 'recvonly' }); } catch {}
    }

    pc.onicecandidate = ({ candidate }) => {
      if (candidate) {
        socketRef.current?.emit('conference:signal', {
          to: remoteId,
          type: 'ice',
          payload: candidate,
        });
      }
    };

    pc.ontrack = ({ streams }) => {
      const remoteStream = streams?.[0];
      if (!remoteStream) return;
      setRemoteStreams((prev) => ({ ...prev, [remoteId]: remoteStream }));
    };

    // Surface this peer's media link going down/up in the activity log. A
    // responder who locks their phone keeps their own socket alive, so the only
    // signal others get is this per-peer connection state.
    pc.onconnectionstatechange = () => {
      const st = pc.connectionState;
      // Overlay this viewer's own media-link state onto the peer's tile badge.
      setPeers((prev) => prev.map((p) => (p.socketId === remoteId ? { ...p, pcState: st } : p)));
      if (st === 'failed') logPeerConnRef.current?.(remoteId, 'disconnected');
      else if (st === 'disconnected') logPeerConnRef.current?.(remoteId, 'reconnecting');
      else if (st === 'connected') logPeerConnRef.current?.(remoteId, 'reconnected');
    };

    // ICE state is the REAL-TIME signal: it goes 'disconnected' within a few
    // seconds of the peer dropping (and back to 'connected' the moment they
    // recover), so the badge reacts immediately instead of waiting for the
    // socket ping timeout. react-native-webrtc also reports this more reliably
    // than connectionState.
    pc.oniceconnectionstatechange = () => {
      const ice = pc.iceConnectionState;
      setPeers((prev) => prev.map((p) => (p.socketId === remoteId ? { ...p, iceState: ice } : p)));
      // Report this link's health to the room so the server logs "reconnecting…"
      // in REAL TIME (deduped server-side), instead of waiting for the socket
      // ping-timeout. Only emit on an actual transition.
      let report = null;
      if (ice === 'disconnected' || ice === 'failed') report = 'reconnecting';
      else if (ice === 'connected' || ice === 'completed') report = 'connected';
      if (report && lastHealthRef.current.get(remoteId) !== report) {
        lastHealthRef.current.set(remoteId, report);
        socketRef.current?.emit('conference:peer-health', { target: remoteId, state: report });
      }
    };

    return pc;
  }, []);

  const closePc = useCallback((remoteId) => {
    const pc = peerConnsRef.current.get(remoteId);
    if (pc) {
      pc.close();
      peerConnsRef.current.delete(remoteId);
    }
    peerConnLevelRef.current.delete(remoteId);
    lastHealthRef.current.delete(remoteId);
    setRemoteStreams((prev) => {
      const next = { ...prev };
      delete next[remoteId];
      return next;
    });
  }, []);

  // Append a connection-state line to the local activity feed (local to this
  // participant — a disconnected client can't write the shared server log).
  const addLocalLog = useCallback((text, level) => {
    setLogs((prev) => [...prev, {
      id: `conn-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      role: 'System',
      name: 'Connection',
      text,
      kind: 'connection',
      level,
      ts: Date.now(),
    }]);
  }, []);

  // Log a peer's media-link transition once per change (deduped via the ref map)
  // so a drop/reconnect isn't spammed by repeated state callbacks.
  const logPeerConn = useCallback((remoteId, level) => {
    const prev = peerConnLevelRef.current.get(remoteId);
    // 'reconnected' is only meaningful after a prior drop — skip the first connect.
    if (level === 'reconnected' && !prev) {
      peerConnLevelRef.current.set(remoteId, 'reconnected');
      return;
    }
    if (prev === level) return;
    peerConnLevelRef.current.set(remoteId, level);
    const peer = peersRef.current.find((p) => p.socketId === remoteId);
    const who = peer ? `${peer.role} ${peer.name}` : 'A participant';
    if (level === 'disconnected') addLocalLog(`🔴 ${who} lost connection`, 'disconnected');
    else if (level === 'reconnecting') addLocalLog(`🟡 ${who} reconnecting…`, 'reconnecting');
    else if (level === 'reconnected') addLocalLog(`🟢 ${who} reconnected`, 'reconnected');
  }, [addLocalLog]);
  useEffect(() => { logPeerConnRef.current = logPeerConn; }, [logPeerConn]);

  const flashReconnected = useCallback(() => {
    setShowReconnected(true);
    if (reconnectedTimerRef.current) clearTimeout(reconnectedTimerRef.current);
    reconnectedTimerRef.current = setTimeout(() => setShowReconnected(false), 3500);
  }, []);

  // Re-join the room we were in, on the SAME (reconnected) socket, so media and
  // peers restore after a drop. Mobile creates its socket in joinRoom, so we
  // can't reuse that here — re-emit on the live socket instead.
  const rejoinCurrentRoom = useCallback(async () => {
    const socket = socketRef.current;
    const t = inRoomTicketRef.current;
    if (!socket || !socket.connected || !t) return;
    peerConnsRef.current.forEach((pc) => pc.close());
    peerConnsRef.current.clear();
    peerConnLevelRef.current.clear();
    setRemoteStreams({});
    const location = await getDeviceLocation();
    socket.emit(
      'conference:join',
      { ticketNumber: t, role, name: name.trim() || role, location, commandCenterId, clientId: clientIdRef.current },
      async (resp) => {
        if (!resp?.ok) return;
        selfIdRef.current = resp.selfId;
        setPeers(resp.peers.map((p) => ({
          socketId: p.socketId, role: p.role, name: p.name, talking: false,
          cameraOff: !!p.cameraOff, status: p.status || 'connected', pcState: 'new', iceState: 'new',
        })));
        for (const peer of resp.peers) {
          const pc = createPc(peer.socketId);
          try {
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            socket.emit('conference:signal', { to: peer.socketId, type: 'offer', payload: offer });
          } catch (err) {
            console.error('rejoin offer error', err);
          }
        }
      }
    );
  }, [role, name, createPc]);
  useEffect(() => { rejoinRef.current = rejoinCurrentRoom; }, [rejoinCurrentRoom]);

  // ── Join room ────────────────────────────────────────────────────────────
  const joinRoom = useCallback(async () => {
    setError('');
    if (!ticket.trim()) {
      setError('Ticket / transaction number is required');
      return;
    }
    if (joiningRef.current) return; // a join is already in flight
    joiningRef.current = true;

    // Tear down any previous socket so we don't duplicate listeners on the
    // shared socket.io manager (a manual disconnect reports 'io client
    // disconnect', so the old handlers no-op).
    if (socketRef.current) {
      const oldMgr = socketRef.current.io;
      if (oldMgr) { oldMgr.off('reconnect_attempt'); oldMgr.off('reconnect_failed'); }
      socketRef.current.disconnect();
      socketRef.current = null;
    }
    // Fresh connection — clear stale reconnection flags.
    intentionalCloseRef.current = false;
    droppedRef.current = false;
    reconnectingLoggedRef.current = false;

    try {
      await getMedia();
    } catch (e) {
      setError('Media access denied: ' + e.message);
      joiningRef.current = false;
      return;
    }

    // Capture this participant's location (best-effort — never blocks joining)
    // and a stable id so background pings group with this responder.
    const location = await getDeviceLocation();
    const responderKey = await getResponderKey();
    clientIdRef.current = responderKey; // stable id for connection-status dedup

    const socket = io(SOCKET_URL, { transports: ['websocket'] });
    socketRef.current = socket;

    socket.on('connect', () => {
      setConnected(true);
      setConnState('connected');
      if (droppedRef.current) {
        droppedRef.current = false;
        reconnectingLoggedRef.current = false;
        addLocalLog('🟢 Reconnected', 'reconnected');
        flashReconnected();
        rejoinRef.current?.(); // latest closure — avoids stale role/name
        flushQueue(SERVER_URL); // sync locations captured while offline
      }
    });
    socket.on('disconnect', (reason) => {
      setConnected(false);
      if (intentionalCloseRef.current || reason === 'io client disconnect') return;
      droppedRef.current = true;
      reconnectingLoggedRef.current = false; // allow this episode's "Reconnecting…" to log
      setConnState('disconnected');
      addLocalLog('🔴 Connection lost', 'disconnected');
    });
    socket.io.on('reconnect_attempt', () => {
      if (intentionalCloseRef.current) return;
      setConnState('reconnecting');
      if (!reconnectingLoggedRef.current) {
        reconnectingLoggedRef.current = true;
        addLocalLog('🟡 Reconnecting…', 'reconnecting');
      }
    });
    socket.io.on('reconnect_failed', () => {
      setConnState('disconnected');
      addLocalLog('🔴 Could not reconnect', 'disconnected');
    });

    socket.on('conference:peer-joined', ({ socketId, role: r, name: n, status }) => {
      setPeers((prev) =>
        prev.find((p) => p.socketId === socketId)
          ? prev
          : [...prev, { socketId, role: r, name: n, talking: false,
                        status: status || 'connected', pcState: 'new', iceState: 'new' }]
      );
    });

    socket.on('conference:peer-left', ({ socketId }) => {
      closePc(socketId);
      setPeers((prev) => prev.filter((p) => p.socketId !== socketId));
    });

    // Server-authoritative per-participant connection status (connected / lost).
    socket.on('conference:peer-status', ({ socketId, status }) => {
      setPeers((prev) =>
        prev.map((p) => (p.socketId === socketId ? { ...p, status } : p))
      );
    });

    socket.on('conference:talking', ({ socketId, talking }) => {
      setPeers((prev) =>
        prev.map((p) => (p.socketId === socketId ? { ...p, talking } : p))
      );
    });

    socket.on('conference:camera', ({ socketId, off }) => {
      setPeers((prev) =>
        prev.map((p) => (p.socketId === socketId ? { ...p, cameraOff: !!off } : p))
      );
    });

    socket.on('conference:log-entry', (entry) => {
      setLogs((prev) => (prev.find((e) => e.id === entry.id) ? prev : [...prev, entry]));
    });

    socket.on('conference:signal', async ({ from, type, payload }) => {
      let pc = peerConnsRef.current.get(from);
      if (!pc) pc = createPc(from);
      try {
        if (type === 'offer') {
          await pc.setRemoteDescription(new RTCSessionDescription(payload));
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          socket.emit('conference:signal', { to: from, type: 'answer', payload: answer });
        } else if (type === 'answer') {
          await pc.setRemoteDescription(new RTCSessionDescription(payload));
        } else if (type === 'ice') {
          await pc.addIceCandidate(new RTCIceCandidate(payload));
        }
      } catch (err) {
        console.error('conference:signal error', err);
      }
    });

    socket.emit(
      'conference:join',
      {
        ticketNumber: ticket.trim(),
        role,
        name: name.trim() || role,
        location,
        commandCenterId,
        clientId: responderKey,
      },
      async (resp) => {
        if (!resp?.ok) {
          setError(resp?.error || 'Failed to join');
          intentionalCloseRef.current = true; // this disconnect is on purpose
          socket.disconnect();
          joiningRef.current = false;
          return;
        }
        selfIdRef.current = resp.selfId;
        inRoomTicketRef.current = ticket.trim(); // remember the room for auto-rejoin

        // Responders share their live position with the command center while
        // on the incident — keeps reporting even if the app is backgrounded.
        if (role === 'Responder') {
          startBackgroundLocation({
            serverUrl: SERVER_URL,
            ticket: ticket.trim(),
            name: name.trim() || role,
            role,
            commandCenterId,
            responderKey,
          });
          // Push any points left over from a previous offline stretch.
          flushQueue(SERVER_URL);
        }
        setPeers(
          resp.peers.map((p) => ({
            socketId: p.socketId,
            role: p.role,
            name: p.name,
            talking: false,
            cameraOff: !!p.cameraOff,
            status: p.status || 'connected',
            pcState: 'new', iceState: 'new',
          }))
        );
        // Merge (don't replace) so local connection events survive a re-join.
        if (Array.isArray(resp.logs)) {
          setLogs((prev) => {
            const ids = new Set(prev.map((e) => e.id));
            return [...prev, ...resp.logs.filter((e) => !ids.has(e.id))]
              .sort((a, b) => (a.ts || 0) - (b.ts || 0));
          });
        }
        // Joiner initiates offer to every existing peer
        for (const peer of resp.peers) {
          const pc = createPc(peer.socketId);
          try {
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            socket.emit('conference:signal', {
              to: peer.socketId,
              type: 'offer',
              payload: offer,
            });
          } catch (err) {
            console.error('createOffer error', err);
          }
        }
        setStage('in-room');
        joiningRef.current = false;
      }
    );
  }, [ticket, role, name, createPc, closePc, getMedia]);

  // Auto-join when launched with a preset role + ticket (agent dashboard).
  const autoJoinDoneRef = useRef(false);
  useEffect(() => {
    if (initialRole && initialTicket && !autoJoinDoneRef.current) {
      autoJoinDoneRef.current = true;
      joinRoom();
    }
  }, [initialRole, initialTicket, joinRoom]);

  // ── Native speech-to-text (expo-speech-recognition) ──────────────────────
  const sttActiveRef = useRef(false);
  // Last emitted transcript + timestamp — used to drop duplicate frames the
  // recognizer sometimes emits across its internal restart boundary.
  const lastTranscriptRef = useRef({ text: '', ts: 0 });

  // POST a transcript to the REST API so it persists server-side even when
  // the socket connection is flaky.
  const postTranscript = useCallback(
    async (text) => {
      if (!ticket?.trim()) return;
      try {
        console.log(text)
        await fetch(`${SOCKET_URL}/api/conference/${encodeURIComponent(ticket.trim())}/transcript`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text,
            role: role || 'Responder',
            name: name?.trim() || role || 'Mobile',
            socketId: selfIdRef.current || null,
          }),
        });
      } catch (e) {
        console.warn('postTranscript failed:', e?.message);
      }
    },
    [ticket, role, name]
  );

  // Recognition lifecycle — follows expo-speech-recognition official usage:
  //   1. requestPermissionsAsync() → if !result.granted, bail
  //   2. ExpoSpeechRecognitionModule.start({ lang, ... })
  //   3. useSpeechRecognitionEvent('start' | 'result' | 'end' | 'error', cb)
  //   4. ExpoSpeechRecognitionModule.stop()
  const startRecognition = useCallback(async () => {
    if (sttActiveRef.current) return;
    lastTranscriptRef.current = { text: '', ts: 0 };

    // Optional availability probe — surfaces clearer error if the device
    // has no recognition engine installed (some stripped Android ROMs).
    if (typeof ExpoSpeechRecognitionModule.isRecognitionAvailable === 'function') {
      try {
        const ok = await ExpoSpeechRecognitionModule.isRecognitionAvailable();
        if (ok === false) {
          setSttStatus('error:no-engine');
          return;
        }
      } catch (_) {}
    }

    const result = await ExpoSpeechRecognitionModule.requestPermissionsAsync();
    if (!result.granted) {
      setSttStatus('denied');
      return;
    }

    try {
      ExpoSpeechRecognitionModule.start({
        lang: 'tl-PH',
        interimResults: false,
        continuous: true,
        maxAlternatives: 1,
        // Use cloud recognition so Filipino works without forcing the user
        // to install an on-device language pack.
        requiresOnDeviceRecognition: false,
        // addsPunctuation: true,
        // iOS: share react-native-webrtc's AVAudioSession instead of taking
        // exclusive ownership (avoids killing the call audio).
        iosCategory: {
          category: 'playAndRecord',
          categoryOptions: ['mixWithOthers', 'defaultToSpeaker'],
        },
        iosTaskHint: 'unspecified',
      });
    } catch (e) {
      setSttStatus(`error:${e?.message || 'start-failed'}`);
      console.warn('Failed to start recognition:', e);
    }
  }, []);

  const stopRecognition = useCallback(() => {
    try { ExpoSpeechRecognitionModule.stop(); } catch {}
  }, []);

  const normalizeTranscript = (text = '') => {
    return text
      .toLowerCase()
      .replace(/[.,!?]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  };

  // ── Speech-recognition events (auto-cleaned up by the hook) ─────────────
  useSpeechRecognitionEvent('start', () => {
    sttActiveRef.current = true;
    setSttStatus('listening');
  });

  useSpeechRecognitionEvent(
    'result',
    (event) => {
      const result = event.results?.[0];

      console.log(event, "event")

      if (!result) return;

      // if (
      //   result.confidence != null &&
      //   result.confidence < 0.45
      // ) {
      //   return;
      // }

      const text =
        result.transcript?.trim();

        console.log(text, "text")

      if (!text) return;

      const normalized =
        normalizeTranscript(text);

      const now = Date.now();

      const last = lastTranscriptRef.current;

      const lastNormalized =
        normalizeTranscript(last.text);

      if (
        normalized === lastNormalized &&
        now - last.ts < 3000
      ) {
        return;
      }

      lastTranscriptRef.current = {
        text,
        ts: now,
      };

      console.log(text)

      transcriptBufferRef.current += ` ${text}`;

      if (flushTimeoutRef.current) {
        clearTimeout(flushTimeoutRef.current);
      }

      flushTimeoutRef.current =
        setTimeout(() => {
          const finalText =
            transcriptBufferRef.current.trim();

          if (!finalText) return;

          socketRef.current?.emit(
            'conference:transcript',
            {
              text: finalText,
            }
          );

          transcriptBufferRef.current = '';
        }, 1200);
    }
  );

  // useSpeechRecognitionEvent('result', (event) => {
  //   if (!event.isFinal) return;
  //   const text = event.results?.[0]?.transcript?.trim();
  //   if (!text) return;
  //   // Drop identical text emitted within a 2s window — guards against the
  //   // recognizer re-emitting the tail of the previous utterance after an
  //   // internal restart in continuous mode.
  //   const now = Date.now();
  //   const last = lastTranscriptRef.current;
  //   if (last.text === text && now - last.ts < 2000) return;
  //   lastTranscriptRef.current = { text, ts: now };
  //   // Primary path: socket → real-time broadcast to the room
  //   socketRef.current?.emit('conference:transcript', { text });
  //   // Persist via REST so the entry survives a momentary socket drop
  //   // postTranscript(text);
  // });

  useSpeechRecognitionEvent('end', () => {
    sttActiveRef.current = false;
    // NOTE: do NOT auto-restart here. `continuous: true` already restarts
    // the engine internally; calling start() again from `end` produces two
    // overlapping recognizers and doubles every transcript. The engine
    // stops only when the user releases PTT or an error fires.
    setSttStatus((s) => (s.startsWith('error') || s === 'denied' ? s : 'idle'));
  });

  useSpeechRecognitionEvent('error', (event) => {
    const code = event?.error || 'unknown';
    // Routine non-errors on user interruption / silence
    if (code === 'no-speech' || code === 'aborted' || code === 'client') return;
    setSttStatus(`error:${code}`);
    console.warn('STT error:', code, event?.message);
  });

  // ── PTT ──────────────────────────────────────────────────────────────────
  const setTalking = useCallback((on) => {
    if (pttRef.current === on) return;
    pttRef.current = on;
    setPtt(on);
    const stream = localStreamRef.current;
    if (stream) stream.getAudioTracks().forEach((t) => (t.enabled = on));
    socketRef.current?.emit('conference:talking', { talking: on });
    if (on) startRecognition();
    else stopRecognition();
  }, [startRecognition, stopRecognition]);

  // ── Teardown / leave ─────────────────────────────────────────────────────
  const teardown = useCallback(() => {
    // Stop sharing location the moment we leave the incident.
    stopBackgroundLocation();
    intentionalCloseRef.current = true; // suppress reconnect banner/log on purposeful close
    inRoomTicketRef.current = '';
    joiningRef.current = false;
    if (reconnectedTimerRef.current) { clearTimeout(reconnectedTimerRef.current); reconnectedTimerRef.current = null; }
    socketRef.current?.emit('conference:leave');
    // Detach shared socket.io manager listeners so they don't accumulate.
    const mgr = socketRef.current?.io;
    if (mgr) { mgr.off('reconnect_attempt'); mgr.off('reconnect_failed'); }
    socketRef.current?.disconnect();
    socketRef.current = null;
    peerConnsRef.current.forEach((pc) => pc.close());
    peerConnsRef.current.clear();
    peerConnLevelRef.current.clear();
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((t) => t.stop());
      localStreamRef.current = null;
    }
    setLocalStream(null);
    setRemoteStreams({});
    // Stop any active speech recognition (listeners auto-clean via the hook)
    try { ExpoSpeechRecognitionModule.stop(); } catch {}
    sttActiveRef.current = false;
    pttRef.current = false;
  }, []);

  const leave = useCallback(() => {
    teardown();
    setPeers([]);
    setLogs([]);
    setStage('role');
    setRole(null);
    setTicket('');
    setPtt(false);
    onBack?.();
  }, [teardown, onBack]);

  useEffect(() => () => teardown(), [teardown]);

  // ── Camera lifecycle ──────────────────────────────────────────────────────
  // Messenger-style: black out the responder's camera when the phone is locked
  // or the app is backgrounded, but keep it live in Picture-in-Picture. The
  // shared hook distinguishes the two via the native `pipModeChanged` event, so
  // the command center sees BLACK (not a frozen frame) the moment the phone is
  // locked, while PiP (home press) keeps the live feed. Only Responders publish
  // video, so it's a no-op for everyone else.
  usePipCameraLifecycle(localStreamRef, {
    enabled: isResponder,
    onCameraOffChange: (off) => socketRef.current?.emit('conference:camera', { off }),
  });

  // Keep the conference alive (audio + connection) when the phone is locked,
  // like Messenger. Started while foregrounded (in-room), stopped on leave/unmount.
  useEffect(() => {
    if (stage !== 'in-room') return undefined;
    startCallKeepAlive({
      title: 'Conference call',
      text: ticket ? `Ticket ${ticket}` : 'Conference in progress',
      video: isResponder,
    });
    return () => stopCallKeepAlive();
  }, [stage]); // eslint-disable-line react-hooks/exhaustive-deps

  // Animated connection-state banner (reconnecting / disconnected / reconnected).
  const netBanner = showReconnected ? (
    <View style={[styles.netBanner, styles.netReconnected]}>
      <Text style={[styles.netBannerText, { color: '#6ee7b7' }]}>✓ Reconnected</Text>
    </View>
  ) : connState === 'reconnecting' ? (
    <View style={[styles.netBanner, styles.netReconnecting]}>
      <ActivityIndicator size="small" color="#fbbf24" />
      <Text style={[styles.netBannerText, { color: '#fbbf24' }]}>Reconnecting…</Text>
    </View>
  ) : connState === 'disconnected' ? (
    <View style={[styles.netBanner, styles.netDisconnected]}>
      <Text style={[styles.netBannerText, { color: '#fca5a5' }]}>⚠ Disconnected — trying to reconnect…</Text>
    </View>
  ) : null;

  // ── Render ───────────────────────────────────────────────────────────────
  if (stage === 'joining') {
    return (
      <SafeAreaView style={styles.safe}>
        <View style={styles.center}>
          <Text style={styles.title}>Joining as {role}…</Text>
          <Text style={styles.subtitle}>Ticket {ticket}</Text>
          {netBanner}
          {!!error && <Text style={styles.errorText}>{error}</Text>}
          <TouchableOpacity onPress={onBack} style={styles.linkBack}>
            <Text style={styles.linkBackText}>← Back</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  if (stage === 'role') {
    return (
      <SafeAreaView style={styles.safe}>
        <View style={styles.center}>
          <Text style={styles.title}>Conference Call</Text>
          <Text style={styles.subtitle}>Select your role</Text>
          {ROLES.map((r) => (
            <TouchableOpacity
              key={r}
              style={[styles.roleBtn, styles.confBtn]}
              onPress={() => { setRole(r); setStage('ticket'); }}
              activeOpacity={0.8}
            >
              <Text style={styles.roleTitle}>{r}</Text>
              <Text style={styles.roleDesc}>Join as {r}</Text>
            </TouchableOpacity>
          ))}
          <TouchableOpacity onPress={onBack} style={styles.linkBack}>
            <Text style={styles.linkBackText}>← Back</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  if (stage === 'ticket') {
    return (
      <SafeAreaView style={styles.safe}>
        <View style={styles.center}>
          <Text style={styles.title}>Join as {role}</Text>
          <Text style={styles.subtitle}>Enter the ticket / transaction number</Text>
          <TextInput
            style={styles.input}
            placeholder="Your name (optional)"
            placeholderTextColor="#6b7280"
            value={name}
            onChangeText={setName}
          />
          <TextInput
            style={styles.input}
            placeholder="Ticket # or Transaction #"
            placeholderTextColor="#6b7280"
            value={ticket}
            onChangeText={setTicket}
            autoFocus
          />
          {!!error && <Text style={styles.errorText}>{error}</Text>}
          <TouchableOpacity style={styles.joinBtn} onPress={joinRoom} activeOpacity={0.8}>
            <Text style={styles.joinBtnText}>Join Conference</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={() => setStage('role')} style={styles.linkBack}>
            <Text style={styles.linkBackText}>← Back</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  // in-room
  const me = { role, name: name || role };
  return (
    <SafeAreaView style={styles.safe}>
      <View style={styles.header}>
        <View>
          <Text style={styles.headerTitle}>Conference</Text>
          <Text style={styles.headerSub}>Ticket {ticket} · CC {commandCenterId}</Text>
        </View>
        <View style={styles.headerRight}>
          <View style={[styles.connDot, connected ? styles.connOk : styles.connBad]}>
            <Text style={styles.connText}>{connected ? 'Connected' : 'Offline'}</Text>
          </View>
          <TouchableOpacity style={styles.leaveBtn} onPress={leave}>
            <Text style={styles.leaveBtnText}>Leave</Text>
          </TouchableOpacity>
        </View>
      </View>

      {netBanner}

      <ScrollView contentContainerStyle={styles.tiles}>
        <View style={[
          styles.tile,
          styles.tileSelf,
          ptt && styles.tileTalking,
          isResponder && styles.tileWithVideo,
        ]}>
          {isResponder && localStream && (
            <RTCView
              streamURL={localStream.toURL()}
              style={styles.tileVideo}
              objectFit="cover"
              mirror={true}
            />
          )}
          <View style={isResponder ? styles.tileOverlayMeta : null}>
            <Text style={styles.tileRole}>{me.role} (You)</Text>
            <Text style={styles.tileName}>{me.name}</Text>
            <Text style={[styles.tileStatus, ptt && styles.tileStatusOn]}>
              {ptt ? 'Talking' : 'Muted'}
            </Text>
          </View>
        </View>
        {peers.map((p) => {
          const showVideo = p.role === 'Responder';
          const stream = remoteStreams[p.socketId];
          const badge = peerConnBadge(p);
          return (
            <View
              key={p.socketId}
              style={[
                styles.tile,
                p.talking && styles.tileTalking,
                showVideo && styles.tileWithVideo,
                badge.tone === 'lost' && styles.tileLost,
              ]}
            >
              <View style={[
                styles.connBadge,
                badge.tone === 'lost' && styles.connBadgeLost,
                badge.tone === 'warn' && styles.connBadgeWarn,
                badge.tone === 'ok' && styles.connBadgeOk,
              ]}>
                <View style={[
                  styles.connBadgeDot,
                  badge.tone === 'lost' && styles.connBadgeDotLost,
                  badge.tone === 'warn' && styles.connBadgeDotWarn,
                  badge.tone === 'ok' && styles.connBadgeDotOk,
                ]} />
                <Text style={styles.connBadgeText}>{badge.text}</Text>
              </View>
              {(badge.icon === 'spinner' || badge.icon === 'nosignal') && (
                <View style={styles.connCenter} pointerEvents="none">
                  {badge.icon === 'spinner' ? (
                    <ActivityIndicator size="large" color="#fbbf24" />
                  ) : (
                    <MaterialCommunityIcons name="wifi-off" size={46} color="#fca5a5" />
                  )}
                </View>
              )}
              {showVideo && stream && (
                <RTCView
                  streamURL={stream.toURL()}
                  style={styles.tileVideo}
                  objectFit="cover"
                />
              )}
              {showVideo && !stream && (
                <View style={[styles.tileVideo, styles.tileVideoPlaceholder]}>
                  <Text style={styles.placeholderText}>Connecting video…</Text>
                </View>
              )}
              {showVideo && stream && p.cameraOff && (
                <View style={styles.cameraOffOverlay}>
                  <Text style={styles.cameraOffIcon}>📷</Text>
                  <Text style={styles.cameraOffText}>Camera off</Text>
                </View>
              )}
              <View style={showVideo ? styles.tileOverlayMeta : null}>
                <Text style={styles.tileRole}>{p.role}</Text>
                <Text style={styles.tileName}>{p.name}</Text>
                <Text style={[styles.tileStatus, p.talking && styles.tileStatusOn]}>
                  {p.talking ? 'Talking' : 'Muted'}
                </Text>
              </View>
            </View>
          );
        })}
        {peers.length === 0 && (
          <Text style={styles.emptyHint}>Waiting for others to join ticket {ticket}…</Text>
        )}

        <View style={styles.logCard}>
          <View style={styles.logHeader}>
            <Text style={styles.logTitle}>Activity Logs</Text>
            <Text style={styles.logSub}>Ticket {ticket} · {logs.length} entries</Text>
          </View>
          <View style={[
            styles.sttBadge,
            sttStatus === 'listening' && styles.sttBadgeOk,
            sttStatus.startsWith('error') && styles.sttBadgeErr,
            (sttStatus === 'unavailable' || sttStatus === 'denied') && styles.sttBadgeWarn,
          ]}>
            <Text style={styles.sttBadgeText}>
              {sttStatus === 'idle' && 'STT ready — hold the talk button to transcribe'}
              {sttStatus === 'listening' && '🎙 Listening (fil-PH)…'}
              {sttStatus === 'denied' && 'Microphone / speech permission denied. Grant it in device settings.'}
              {sttStatus.startsWith('error') && `STT error: ${sttStatus.slice(6)}`}
            </Text>
          </View>
          {logs.length === 0 ? (
            <Text style={styles.logEmpty}>
              No transcribed activity yet. Transcripts from any client (web or mobile) appear here.
            </Text>
          ) : (
            logs.map((e) =>
              e.kind === 'connection' ? (
                <View key={e.id} style={styles.logEvent}>
                  <Text style={[styles.logConnText, connLevelStyle(e.level)]}>{e.text}</Text>
                  <Text style={styles.logTime}>{new Date(e.ts).toLocaleTimeString()}</Text>
                </View>
              ) : e.kind === 'event' ? (
                <View key={e.id} style={styles.logEvent}>
                  <Text style={styles.logEventText}>{e.role} {e.name} {e.text}</Text>
                  <Text style={styles.logTime}>{new Date(e.ts).toLocaleTimeString()}</Text>
                </View>
              ) : (
                <View key={e.id} style={styles.logEntry}>
                  <View style={styles.logEntryHead}>
                    <Text style={styles.logRole}>{e.role}</Text>
                    <Text style={styles.logName}>{e.name}</Text>
                    <Text style={styles.logTime}>
                      {new Date(e.ts).toLocaleTimeString()}
                    </Text>
                  </View>
                  <Text style={styles.logText}>{e.text}</Text>
                </View>
              )
            )
          )}
        </View>
      </ScrollView>

      <View style={styles.footer}>
        <TouchableOpacity
          style={[styles.pttBtn, ptt && styles.pttBtnActive]}
          onPressIn={() => setTalking(true)}
          onPressOut={() => setTalking(false)}
          activeOpacity={1}
        >
          <Text style={[styles.pttText, ptt && styles.pttTextActive]}>
            {ptt ? '🎙 Talking…' : 'Hold to Talk'}
          </Text>
        </TouchableOpacity>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#0a0a0f' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24 },
  title: { fontSize: 26, fontWeight: '700', color: '#f9fafb', marginBottom: 8, textAlign: 'center' },
  subtitle: { fontSize: 15, color: '#9ca3af', marginBottom: 28, textAlign: 'center' },
  roleBtn: {
    width: '100%',
    paddingVertical: 24,
    paddingHorizontal: 24,
    borderRadius: 16,
    alignItems: 'center',
    marginBottom: 14,
  },
  confBtn: { backgroundColor: '#047857' },
  roleTitle: { fontSize: 18, fontWeight: '700', color: '#fff', marginBottom: 4 },
  roleDesc: { fontSize: 13, color: 'rgba(255,255,255,0.75)' },
  input: {
    width: '100%',
    backgroundColor: '#111827',
    borderColor: '#374151',
    borderWidth: 1,
    borderRadius: 10,
    color: '#f9fafb',
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 16,
    marginBottom: 12,
  },
  joinBtn: {
    width: '100%',
    backgroundColor: '#10b981',
    paddingVertical: 14,
    borderRadius: 10,
    alignItems: 'center',
    marginTop: 4,
  },
  joinBtnText: { color: '#052e1e', fontWeight: '700', fontSize: 16 },
  errorText: { color: '#f87171', marginBottom: 8, alignSelf: 'flex-start' },
  linkBack: { marginTop: 18, padding: 8 },
  linkBackText: { color: '#9ca3af', fontSize: 14 },

  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomColor: '#1f2937',
    borderBottomWidth: 1,
  },
  headerTitle: { color: '#f9fafb', fontSize: 18, fontWeight: '700' },
  headerSub: { color: '#9ca3af', fontSize: 12 },
  headerRight: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  connDot: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999, marginRight: 8 },
  connOk: { backgroundColor: '#064e3b' },
  connBad: { backgroundColor: '#7f1d1d' },
  connText: { color: '#fff', fontSize: 11, fontWeight: '600' },
  leaveBtn: { backgroundColor: '#ef4444', paddingHorizontal: 14, paddingVertical: 8, borderRadius: 8 },
  leaveBtnText: { color: '#fff', fontWeight: '700' },

  tiles: { padding: 16, gap: 12 },
  tile: {
    backgroundColor: '#1f2937',
    borderColor: '#374151',
    borderWidth: 2,
    borderRadius: 14,
    padding: 16,
    alignItems: 'center',
    marginBottom: 12,
  },
  tileSelf: { borderColor: '#3b82f6' },
  tileTalking: { borderColor: '#10b981', backgroundColor: '#052e1e' },
  tileWithVideo: { padding: 0, overflow: 'hidden', minHeight: 220 },
  tileVideo: { width: '100%', height: 220, backgroundColor: '#000' },
  tileVideoPlaceholder: { alignItems: 'center', justifyContent: 'center' },
  placeholderText: { color: '#6b7280', fontSize: 12 },
  cameraOffOverlay: {
    position: 'absolute',
    top: 0, left: 0, right: 0, bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: '#0a0a0f',
  },
  cameraOffIcon: { fontSize: 30, opacity: 0.5 },
  cameraOffText: { color: '#9ca3af', fontSize: 13, fontWeight: '600' },

  // Per-participant connection-status badge (top-left of each tile).
  connBadge: {
    position: 'absolute',
    top: 8,
    left: 8,
    zIndex: 2,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    backgroundColor: 'rgba(0,0,0,0.6)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.15)',
  },
  connBadgeOk: { borderColor: 'rgba(16,185,129,0.55)' },
  connBadgeWarn: { borderColor: 'rgba(245,158,11,0.65)' },
  connBadgeLost: { backgroundColor: 'rgba(220,38,38,0.85)', borderColor: 'rgba(220,38,38,0.9)' },
  connBadgeDot: { width: 7, height: 7, borderRadius: 4 },
  connBadgeDotOk: { backgroundColor: '#10b981' },
  connBadgeDotWarn: { backgroundColor: '#f59e0b' },
  connBadgeDotLost: { backgroundColor: '#ffffff' },
  connBadgeText: { color: '#f9fafb', fontSize: 11, fontWeight: '700' },
  // Big connecting/reconnecting spinner or no-signal icon, centered on the tile.
  connCenter: {
    position: 'absolute',
    top: 0, left: 0, right: 0, bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(10,10,15,0.45)',
  },
  tileLost: { borderColor: '#7f1d1d', opacity: 0.7 },
  tileOverlayMeta: {
    position: 'absolute',
    left: 0, right: 0, bottom: 0,
    padding: 10,
    backgroundColor: 'rgba(0,0,0,0.55)',
    alignItems: 'center',
  },
  tileRole: { color: '#9ca3af', fontSize: 11, textTransform: 'uppercase', letterSpacing: 1 },
  tileName: { color: '#f9fafb', fontSize: 17, fontWeight: '700', marginVertical: 4 },
  tileStatus: { color: '#9ca3af', fontSize: 12 },
  tileStatusOn: { color: '#6ee7b7', fontWeight: '700' },
  emptyHint: { color: '#6b7280', textAlign: 'center', marginTop: 20 },

  logCard: {
    backgroundColor: '#111827',
    borderColor: '#1f2937',
    borderWidth: 1,
    borderRadius: 12,
    marginTop: 16,
    overflow: 'hidden',
  },
  logHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: 12,
    borderBottomColor: '#1f2937',
    borderBottomWidth: 1,
    backgroundColor: '#0f172a',
  },
  logTitle: { color: '#f9fafb', fontSize: 15, fontWeight: '700' },
  logSub: { color: '#9ca3af', fontSize: 11 },
  logEmpty: { color: '#6b7280', fontSize: 13, padding: 14, textAlign: 'center' },
  sttBadge: {
    marginHorizontal: 10,
    marginTop: 10,
    padding: 8,
    borderRadius: 6,
    backgroundColor: '#1f2937',
    borderLeftColor: '#6b7280',
    borderLeftWidth: 3,
  },
  sttBadgeOk: { borderLeftColor: '#10b981', backgroundColor: '#052e1e' },
  sttBadgeErr: { borderLeftColor: '#ef4444', backgroundColor: '#3f1212' },
  sttBadgeWarn: { borderLeftColor: '#f59e0b', backgroundColor: '#3a2806' },
  sttBadgeText: { color: '#e5e7eb', fontSize: 12, lineHeight: 16 },
  logEntry: {
    backgroundColor: '#1f2937',
    borderLeftColor: '#10b981',
    borderLeftWidth: 3,
    borderRadius: 6,
    padding: 10,
    marginHorizontal: 10,
    marginVertical: 5,
  },
  logEntryHead: { flexDirection: 'row', alignItems: 'baseline', marginBottom: 3 },
  logRole: {
    color: '#6ee7b7',
    fontSize: 10,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 1,
    marginRight: 6,
  },
  logName: { color: '#f9fafb', fontSize: 13, fontWeight: '600' },
  logTime: { color: '#6b7280', fontSize: 11, marginLeft: 'auto' },
  logText: { color: '#e5e7eb', fontSize: 13, lineHeight: 18 },

  // System join/leave events — quieter, no accent bar
  logEvent: {
    flexDirection: 'row',
    alignItems: 'baseline',
    paddingHorizontal: 16,
    paddingVertical: 5,
  },
  logEventText: { flex: 1, color: '#9ca3af', fontSize: 12, fontStyle: 'italic' },
  logConnText: { flex: 1, fontSize: 12, fontWeight: '600' },

  // Connection-state banner
  netBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 9,
    paddingHorizontal: 14,
    marginHorizontal: 12,
    marginTop: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
  netBannerText: { fontSize: 13, fontWeight: '700' },
  netReconnecting: { backgroundColor: 'rgba(245,158,11,0.15)', borderColor: 'rgba(245,158,11,0.45)' },
  netDisconnected: { backgroundColor: 'rgba(220,38,38,0.15)', borderColor: 'rgba(220,38,38,0.5)' },
  netReconnected: { backgroundColor: 'rgba(16,185,129,0.15)', borderColor: 'rgba(16,185,129,0.5)' },

  footer: { padding: 20, alignItems: 'center', borderTopColor: '#1f2937', borderTopWidth: 1 },
  pttBtn: {
    backgroundColor: '#1f2937',
    borderColor: '#10b981',
    borderWidth: 3,
    paddingHorizontal: 40,
    paddingVertical: 22,
    borderRadius: 999,
    minWidth: 240,
    alignItems: 'center',
  },
  pttBtnActive: { backgroundColor: '#10b981', transform: [{ scale: 1.05 }] },
  pttText: { color: '#f9fafb', fontWeight: '700', fontSize: 17 },
  pttTextActive: { color: '#052e1e' },
});
