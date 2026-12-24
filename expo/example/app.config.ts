import type { ExpoConfig } from 'expo/config';

// The app's own domain. `server/` must answer there, over https.
const domain = process.env.EXPO_PUBLIC_KAMUI_DOMAIN ?? 'mygame.example';

const config: ExpoConfig = {
  name: 'Kamui ping',
  slug: 'kamui-ping',
  version: '0.1.0',
  ios: { bundleIdentifier: process.env.IOS_BUNDLE_ID ?? 'example.mygame' },
  android: { package: process.env.ANDROID_PACKAGE ?? 'example.mygame' },
  plugins: ['expo-secure-store', 'expo-web-browser', ['@starknetfoundation/kamui-expo', { domain }]],
};

export default config;
