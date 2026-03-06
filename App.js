import React, { useState } from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import RoleSelectScreen from './src/screens/RoleSelectScreen';
import CitizenScreen from './src/screens/CitizenScreen';
import AgentScreen from './src/screens/AgentScreen';

export default function App() {
  const [role, setRole] = useState(null); // null | 'citizen' | 'agent'

  return (
    <SafeAreaProvider>
      <StatusBar style="light" backgroundColor="#0a0a0f" />
      {!role && <RoleSelectScreen onSelect={setRole} />}
      {role === 'citizen' && <CitizenScreen onBack={() => setRole(null)} />}
      {role === 'agent' && <AgentScreen onBack={() => setRole(null)} />}
    </SafeAreaProvider>
  );
}
