import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.joshiees.leftout',
  appName: 'leftout',
  webDir: 'public',
  // The app loads the live site, so every Vercel deploy updates the app automatically.
  server: { url: 'https://leftout-app.vercel.app', cleartext: false },
};

export default config;
