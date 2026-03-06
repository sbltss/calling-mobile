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
export function useWebRTC({ onConnectionState } = {}) {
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

    return pc;
  }, [onConnectionState]);

  const getLocalStream = useCallback(async (video = true) => {
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((t) => t.stop());
    }
    const stream = await mediaDevices.getUserMedia({ audio: true, video });
    localStreamRef.current = stream;
    setLocalStream(stream);
    return stream;
  }, []);

  const addStreamToPeer = useCallback((stream) => {
    stream.getTracks().forEach((track) => {
      pcRef.current?.addTrack(track, stream);
    });
  }, []);

  const createOffer = useCallback(async () => {
    const pc = pcRef.current;
    const offer = await pc.createOffer();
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
    createOffer,
    createAnswer,
    setAnswer,
    addIceCandidate,
    hangup,
    localStream,
    remoteStream,
  };
}
