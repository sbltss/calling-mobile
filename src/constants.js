// ── Change this to your machine's LAN IP when testing on a physical device ──
// Android emulator can use 10.0.2.2 to reach host localhost.
// Physical devices must use the host machine's LAN IP (same Wi-Fi).
import { Platform } from 'react-native';

const HOST_LAN_IP = '192.168.3.89'; // host machine LAN IP — keep in sync with your network
const PORT = 3001;

export const SOCKET_URL = Platform.select({
  android: `http://${HOST_LAN_IP}:${PORT}`,
  ios: `http://${HOST_LAN_IP}:${PORT}`,
  default: `http://localhost:${PORT}`,
});

// REST base for non-socket calls (e.g. background location pings). Same origin
// as the signaling server.
export const SERVER_URL = SOCKET_URL;

// This build serves a single command center. Change if you add CC selection.
export const COMMAND_CENTER_ID = 'default';

export const ICE_SERVERS = {
  iceServers: [
    {
      url: "turns:turn.defensys.ph:5349",
      username: "defensys.dgsi",
      credential: "Defensys@2025?",
    },
    {
      url: "turns:turn.defensys.ph:5349",
      username: "defensys.dgsi",
      credential: "Defensys@2025?",
    },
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
