// Learn more https://docs.expo.io/guides/customizing-metro
const { getDefaultConfig } = require('expo/metro-config');

/** @type {import('expo/metro-config').MetroConfig} */
const config = getDefaultConfig(__dirname);

// react-native-webrtc 124.x ships a nested event-target-shim whose `exports`
// map doesn't expose "./index". Disable Metro's strict package-exports
// resolution so it falls back to file-based resolution silently.
config.resolver.unstable_enablePackageExports = false;

module.exports = config;
