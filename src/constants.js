// ── Change this to your machine's LAN IP when testing on a physical device ──
// e.g. 'http://192.168.1.10:3001'
export const SOCKET_URL = 'http://localhost:3001';

export const ICE_SERVERS = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],
};

export const EMERGENCY_TYPES = [
  'Medical Emergency',
  'Fire',
  'Crime in Progress',
  'Traffic Accident',
  'Natural Disaster',
  'Other',
];
