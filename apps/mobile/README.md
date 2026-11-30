# Gumply iOS spike (Capacitor)

Phase 0 throwaway: a minimal Capacitor shell around the built web app, whose
engine (the real Hono app + `VaultStore`) runs in a Web Worker over an
in-memory, IndexedDB-backed vault. Nothing here merges to main.

The Xcode project is generated on CI (there is no Xcode on the dev server):

```sh
npm install --ignore-scripts
npm run build -w @gumply/core
node apps/web/scripts/build-spike-worker.mjs
VITE_GUMPLY_WORKER=1 npm run build -w @gumply/web
npm run assets --workspace @gumply/mobile
cd apps/mobile
npx cap add ios
npx cap sync ios
```

`.github/workflows/ios-spike.yml` does the above on `macos-latest`, builds the
app for the Simulator (unsigned), boots it, launches it and uploads a
screenshot. It does not run on this machine.
