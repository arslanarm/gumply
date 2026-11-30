import type { CapacitorConfig } from "@capacitor/cli";

// The spike's idle shell: the built web app (which runs the engine in a Worker
// over IndexedDB) is copied to www/ before `cap sync`.
const config: CapacitorConfig = {
  appId: "app.gumply.spike",
  appName: "Gumply Spike",
  webDir: "www",
  ios: {
    contentInset: "always",
  },
};

export default config;
