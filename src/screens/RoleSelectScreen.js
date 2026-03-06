import React from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  SafeAreaView,
} from 'react-native';

export default function RoleSelectScreen({ onSelect }) {
  return (
    <SafeAreaView style={styles.safe}>
      <View style={styles.container}>
        <Text style={styles.title}>Emergency Call Center</Text>
        <Text style={styles.subtitle}>Select your role to continue</Text>

        <TouchableOpacity
          style={[styles.roleBtn, styles.citizenBtn]}
          onPress={() => onSelect('citizen')}
          activeOpacity={0.8}
        >
          <Text style={styles.roleTitle}>I need help</Text>
          <Text style={styles.roleDesc}>Report an emergency</Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={[styles.roleBtn, styles.agentBtn]}
          onPress={() => onSelect('agent')}
          activeOpacity={0.8}
        >
          <Text style={styles.roleTitle}>I am an Agent</Text>
          <Text style={styles.roleDesc}>Open command center</Text>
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
    marginBottom: 40,
  },
  roleBtn: {
    width: '100%',
    paddingVertical: 28,
    paddingHorizontal: 24,
    borderRadius: 16,
    alignItems: 'center',
    marginBottom: 16,
  },
  citizenBtn: { backgroundColor: '#dc2626' },
  agentBtn: { backgroundColor: '#1d4ed8' },
  roleTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: '#fff',
    marginBottom: 4,
  },
  roleDesc: { fontSize: 13, color: 'rgba(255,255,255,0.7)' },
});
