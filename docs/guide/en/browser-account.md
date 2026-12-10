# The browser app and your account

Gumply also runs in a browser at `gumply.plony.kz`. Local vaults stay in this browser only; signing in is optional and only needed to sync vaults between devices.

## Signing in

Sign-in uses Authorization Code with PKCE against the same Gumply account as the desktop app. The access token stays in memory; only a rotating refresh token and your account and device identity are kept in the browser's IndexedDB. Nothing is written to `localStorage`.

After signing in, this browser is one of your devices. You can either:

- **Approve it from a device you already use.** This browser shows a six-digit code; choose Settings → Account → Approve a new device on the device you already use and type the code there. Only continue if you are holding that device.
- **Type your 12-word recovery key.** The desktop app showed it once during setup. It can add this browser without another device.

The browser appears in the desktop's Settings → Devices list and can be revoked there. A revoked browser is signed out the next time it asks the server.

## "This is a shared computer"

Choose this at sign-in when others may use the same browser profile. It keeps no refresh token at all, so the session ends when the tab closes. Keys and synced data stay in memory only, and signing out deletes them. Do not use a shared profile for a vault you want to stay signed in on.

## "Forget this browser"

Settings → Account → Forget this browser signs out, deletes this browser's device keys and tokens, and deletes the local copies of synced vaults. Local-only vaults are kept unless you tick the box to delete them too.

## What protects your keys, plainly

- Your private keys are **non-extractable WebCrypto keys**: scripts cannot read their bytes, even injected script. They can still *use* the keys while the page is open, so the integrity of `gumply.plony.kz` is the real protection. That is why the app is served only from that origin, with a strict Content-Security-Policy and no third-party scripts.
- The keys sit in this browser's profile on disk. Unlike the desktop app, no operating-system keychain guards them. Anyone with the profile (a shared computer, a stolen unlocked laptop, a profile backup) can open the site and use them.
- Synced vaults are decrypted into the browser's storage as plain files, just as a desktop vault is plain on disk.
- If you lose every device and the recovery key, nobody, including us, can decrypt the data on the server. Vault folders on your disks are unaffected.
