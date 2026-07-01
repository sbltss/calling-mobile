import { registerRootComponent } from 'expo';
import App from './App';
// Registers the background location task before the app mounts so it exists
// when expo-location delivers background updates.
import './src/locationTask';

registerRootComponent(App);
