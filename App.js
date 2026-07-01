import React, { useState } from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import RoleSelectScreen from './src/screens/RoleSelectScreen';
import CitizenScreen from './src/screens/CitizenScreen';
import AgentScreen from './src/screens/AgentScreen';
import ConferenceScreen from './src/screens/ConferenceScreen';

export default function App() {
  const [role, setRole] = useState(null); // null | 'citizen' | 'agent' | 'conference'
  const [commandCenterId, setCommandCenterId] = useState(''); // scopes the whole session
  const [agentName, setAgentName] = useState(''); // kept so it survives agent↔conference hops
  const [conferenceInit, setConferenceInit] = useState(null); // { role, ticket, name } | null

  const cc = commandCenterId.trim() || 'default';

  return (
    <SafeAreaProvider>
      <StatusBar style="light" backgroundColor="#0a0a0f" />
      {!role && (
        <RoleSelectScreen
          commandCenterId={commandCenterId}
          onChangeCommandCenter={setCommandCenterId}
          onSelect={setRole}
        />
      )}
      {role === 'citizen' && <CitizenScreen commandCenterId={cc} onBack={() => setRole(null)} />}
      {role === 'agent' && (
        <AgentScreen
          commandCenterId={cc}
          defaultName={agentName}
          onNameChange={setAgentName}
          onBack={() => setRole(null)}
          onJoinConference={(ticket) => {
            setConferenceInit({ role: 'Agent', ticket, name: agentName.trim() || 'Agent' });
            setRole('conference');
          }}
        />
      )}
      {role === 'conference' && (
        <ConferenceScreen
          commandCenterId={cc}
          initialRole={conferenceInit?.role}
          initialTicket={conferenceInit?.ticket}
          initialName={conferenceInit?.name}
          onBack={() => {
            const returnToAgent = !!conferenceInit;
            setConferenceInit(null);
            setRole(returnToAgent ? 'agent' : null);
          }}
        />
      )}
    </SafeAreaProvider>
  );
}
