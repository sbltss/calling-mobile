import React from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  SafeAreaView,
} from 'react-native';

// Mirrors the web landing: enter a Command Center ID first, then pick a role.
// The CC id scopes agents / departments / responders / citizens to one center.
export default function RoleSelectScreen({ commandCenterId, onChangeCommandCenter, onSelect }) {
  const ccReady = (commandCenterId || '').trim().length > 0;
  const pick = (role) => { if (ccReady) onSelect(role); };

  return (
    <SafeAreaView style={styles.safe}>
      <View style={styles.container}>
        <Text style={styles.title}>Emergency Call Center</Text>
        <Text style={styles.subtitle}>Enter your Command Center, then select your role</Text>

        <View style={styles.ccField}>
          <Text style={styles.ccLabel}>Command Center ID</Text>
          <TextInput
            style={styles.ccInput}
            value={commandCenterId}
            onChangeText={onChangeCommandCenter}
            placeholder="e.g. metro-manila-01"
            placeholderTextColor="#6b7280"
            autoCapitalize="none"
            autoCorrect={false}
          />
          {!ccReady && (
            <Text style={styles.ccHint}>
              Required — separates agents, departments and responders per center.
            </Text>
          )}
        </View>

        <TouchableOpacity
          style={[styles.roleBtn, styles.citizenBtn, !ccReady && styles.roleBtnDisabled]}
          onPress={() => pick('citizen')}
          activeOpacity={0.8}
          disabled={!ccReady}
        >
          <Text style={styles.roleTitle}>I need help</Text>
          <Text style={styles.roleDesc}>Report an emergency</Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={[styles.roleBtn, styles.agentBtn, !ccReady && styles.roleBtnDisabled]}
          onPress={() => pick('agent')}
          activeOpacity={0.8}
          disabled={!ccReady}
        >
          <Text style={styles.roleTitle}>I am an Agent</Text>
          <Text style={styles.roleDesc}>Open command center</Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={[styles.roleBtn, styles.conferenceBtn, !ccReady && styles.roleBtnDisabled]}
          onPress={() => pick('conference')}
          activeOpacity={0.8}
          disabled={!ccReady}
        >
          <Text style={styles.roleTitle}>Department / Responder</Text>
          <Text style={styles.roleDesc}>Go online &amp; join tickets</Text>
        </TouchableOpacity>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#0a0a0f' },
  container: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  title: {
    fontSize: 28,
    fontWeight: '700',
    color: '#f9fafb',
    marginBottom: 8,
    textAlign: 'center',
  },
  subtitle: {
    fontSize: 15,
    color: '#9ca3af',
    marginBottom: 28,
    textAlign: 'center',
  },
  ccField: { width: '100%', marginBottom: 24 },
  ccLabel: { fontSize: 13, color: '#9ca3af', fontWeight: '600', marginBottom: 6 },
  ccInput: {
    backgroundColor: '#1f2937',
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    color: '#e5e7eb',
    fontSize: 16,
    borderWidth: 1,
    borderColor: '#374151',
  },
  ccHint: { fontSize: 12, color: '#6b7280', marginTop: 6 },
  roleBtn: {
    width: '100%',
    paddingVertical: 28,
    paddingHorizontal: 24,
    borderRadius: 16,
    alignItems: 'center',
    marginBottom: 16,
  },
  roleBtnDisabled: { opacity: 0.45 },
  citizenBtn: { backgroundColor: '#dc2626' },
  agentBtn: { backgroundColor: '#1d4ed8' },
  conferenceBtn: { backgroundColor: '#047857' },
  roleTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: '#fff',
    marginBottom: 4,
  },
  roleDesc: { fontSize: 13, color: 'rgba(255,255,255,0.7)' },
});
