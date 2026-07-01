import { useRef, useCallback, useState } from 'react';
import {
  RTCPeerConnection,
  RTCSessionDescription,
  RTCIceCandidate,
  mediaDevices,
} from 'react-native-webrtc';
import { ICE_SERVERS } from '../constants';

/**
 * Manages a single RTCPeerConnection for React Native (react-native-webrtc 124+).
 * Exposes localStream and remoteStream for use with <RTCView streamURL={...} />.
 */
export function useWebRTC({ onConnectionState, onIceConnectionState } = {}) {
  const pcRef = useRef(null);
  const localStreamRef = useRef(null);
  const iceCandidateQueue = useRef([]);

  const [localStream, setLocalStream] = useState(null);
  const [remoteStream, setRemoteStream] = useState(null);

  const createPeerConnection = useCallback((onIceCandidate) => {
    if (pcRef.current) {
      pcRef.current.close();
      pcRef.current = null;
    }

    const pc = new RTCPeerConnection(ICE_SERVERS);
    pcRef.current = pc;
    iceCandidateQueue.current = [];

    pc.onicecandidate = ({ candidate }) => {
      if (candidate) onIceCandidate(candidate);
    };

    pc.ontrack = ({ streams }) => {
      if (streams?.[0]) setRemoteStream(streams[0]);
    };

    pc.onconnectionstatechange = () => {
      onConnectionState?.(pc.connectionState);
    };

    // ICE state changes fire sooner than connectionState, so the UI can show
    // "Reconnecting…/Connection lost" the moment the link degrades (matches web).
    pc.oniceconnectionstatechange = () => {
      onIceConnectionState?.(pc.iceConnectionState);
    };

    return pc;
  }, [onConnectionState, onIceConnectionState]);

  const getLocalStream = useCallback(async (video = true) => {
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((t) => t.stop());
    }
    let stream;
    try {
      stream = await mediaDevices.getUserMedia({ audio: true, video });
    } catch (err) {
      if (video) {
        // Camera unavailable / denied — fall back to audio-only so the call
        // still connects (matches the web client).
        console.warn('getUserMedia(video) failed, falling back to audio-only:', err);
        stream = await mediaDevices.getUserMedia({ audio: true, video: false });
      } else {
        throw err;
      }
    }
    localStreamRef.current = stream;
    setLocalStream(stream);
    return stream;
  }, []);

  const addStreamToPeer = useCallback((stream) => {
    stream.getTracks().forEach((track) => {
      pcRef.current?.addTrack(track, stream);
    });
  }, []);

  // Ensure the SDP carries a video m-line even when we have no local video
  // track, so we can still RECEIVE the peer's camera. Call before
  // createOffer/createAnswer. Mirrors the web hook's ensureVideoTransceiver.
  const ensureVideoTransceiver = useCallback(() => {
    const pc = pcRef.current;
    if (!pc) return;
    const hasVideo = pc.getTransceivers().some((t) =>
      t.sender?.track?.kind === 'video' ||
      t.receiver?.track?.kind === 'video' ||
      (t.mid != null && t.kind === 'video')
    );
    if (!hasVideo) pc.addTransceiver('video', { direction: 'sendrecv' });
  }, []);

  const createOffer = useCallback(async () => {
    const pc = pcRef.current;
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    return offer;
  }, []);

  // Mid-call renegotiation: apply a new remote offer on the EXISTING peer
  // connection (do NOT recreate it — that would tear down media) and return an
  // answer. Used to respond to an agent-driven ICE restart.
  const applyRemoteOffer = useCallback(async (offer) => {
    const pc = pcRef.current;
    if (!pc) return null;
    await pc.setRemoteDescription(new RTCSessionDescription(offer));
    for (const c of iceCandidateQueue.current) {
      try { await pc.addIceCandidate(new RTCIceCandidate(c)); } catch {}
    }
    iceCandidateQueue.current = [];
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    return answer;
  }, []);

  // Trigger an ICE restart on the existing pc. Returns a fresh offer (new ICE
  // credentials) so a new network path can be probed without dropping media.
  const restartIce = useCallback(async () => {
    const pc = pcRef.current;
    if (!pc) return null;
    if (typeof pc.restartIce === 'function') pc.restartIce();
    const offer = await pc.createOffer({ iceRestart: true });
    await pc.setLocalDescription(offer);
    return offer;
  }, []);

  const createAnswer = useCallback(async (offer) => {
    const pc = pcRef.current;
    await pc.setRemoteDescription(new RTCSessionDescription(offer));
    for (const c of iceCandidateQueue.current) {
      await pc.addIceCandidate(new RTCIceCandidate(c));
    }
    iceCandidateQueue.current = [];
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    return answer;
  }, []);

  const setAnswer = useCallback(async (answer) => {
    const pc = pcRef.current;
    await pc.setRemoteDescription(new RTCSessionDescription(answer));
    for (const c of iceCandidateQueue.current) {
      await pc.addIceCandidate(new RTCIceCandidate(c));
    }
    iceCandidateQueue.current = [];
  }, []);

  const addIceCandidate = useCallback(async (candidate) => {
    const pc = pcRef.current;
    if (!pc) return;
    if (pc.remoteDescription) {
      await pc.addIceCandidate(new RTCIceCandidate(candidate));
    } else {
      iceCandidateQueue.current.push(candidate);
    }
  }, []);

  const hangup = useCallback(() => {
    if (pcRef.current) {
      pcRef.current.close();
      pcRef.current = null;
    }
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((t) => t.stop());
      localStreamRef.current = null;
    }
    setLocalStream(null);
    setRemoteStream(null);
  }, []);

  return {
    createPeerConnection,
    getLocalStream,
    addStreamToPeer,
    ensureVideoTransceiver,
    createOffer,
    createAnswer,
    setAnswer,
    applyRemoteOffer,
    restartIce,
    addIceCandidate,
    hangup,
    localStream,
    localStreamRef, // exposed so camera-lifecycle hooks can read the live stream
    remoteStream,
  };
}
