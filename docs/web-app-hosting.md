# Hosting the browser app (static build)

The browser app is a static build of `apps/web` with `VITE_GUMPLY_WORKER=1`
(the engine runs in a Worker; nothing is sent to a server unless you sign in and
sync). CI's **web artifact** job uploads `gumply-web-<version>.tar.gz`; the owner
deploys it, agents never touch `/srv` or Docker.

## What is in the artifact

- `index.html`, hashed `assets/`, `engine-worker.js`, `theme-boot.js`;
- `_headers` — the headers the build needs (below).
- It does **not** contain the e2e-only sync test Worker or the test fetch hook;
  `scripts/check-web-dist.mjs` fails the build if they appear.

## Deploy

1. Download and verify the artifact from the workflow run (or a release once
   attached), then extract it to a directory Caddy serves:
   `tar xzf gumply-web-<version>.tar.gz -C /path/to/current`.
2. Point Caddy at that directory. `gumply.plony.kz` is one origin with path
   routing: `/api/*`, `/healthz` and `/readyz` go to `sync-api`; everything else
   is the static app, with `index.html` as the SPA fallback.
3. Apply the headers from `_headers` (it is a small `Name: value` list, not
   native Caddy syntax). Equivalent Caddy:

   ```caddy
   gumply.plony.kz {
     handle /api/* {
       reverse_proxy 127.0.0.1:8877   # placeholder: the sync-api port
     }
     handle /healthz {
       reverse_proxy 127.0.0.1:8877
     }
     handle /readyz {
       reverse_proxy 127.0.0.1:8877
     }
     handle {
       root * /path/to/current

       header {
         Content-Security-Policy "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' https://auth.gumply.plony.kz; media-src 'self' blob:; worker-src 'self' blob:; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self' https://auth.gumply.plony.kz; frame-ancestors 'none'; manifest-src 'self'"
         Cross-Origin-Opener-Policy "same-origin"
         Referrer-Policy "no-referrer"
         Permissions-Policy "accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()"
       }

       # Only content-addressed assets are immutable; index.html, the Workers and
       # theme-boot.js must revalidate (a stale engine-worker.js after an upgrade
       # would run an old engine under a new UI). Matchers keep the two from
       # overwriting each other (an unmatched header would run last).
       @immutable path /assets/*
       header @immutable Cache-Control "public, max-age=31536000, immutable"
       @mutable not path /assets/*
       header @mutable Cache-Control "no-cache"

       try_files {path} /index.html
       file_server
     }
   }
   ```

Why each CSP source:
- `script-src 'self' 'wasm-unsafe-eval'` — bundled scripts only; Mermaid's wasm
  path. No inline scripts (the theme boot is `theme-boot.js`).
- `style-src 'unsafe-inline'` — TipTap/KaTeX/Mermaid write element styles.
- `img-src data: blob:` / `media-src blob:` — pasted data images and attachment
  blob URLs; `font-src data:` for KaTeX's embedded fonts.
- `worker-src 'self' blob:` — the engine Worker (and any blob Worker).
- `connect-src 'self'` — the Worker transport is in-process, so nothing leaves
  the origin for local vaults; `https://auth.gumply.plony.kz` is sign-in.
- `frame-src 'self'` — external web embeds are not part of slice 1; revisit when
  they ship in browser mode.

## Smoke test

`npx playwright test --config e2e/playwright.csp.config.ts` builds the artifact,
serves it on a free port with exactly these headers, runs open→edit→save→reload
and KaTeX + Mermaid pages, and fails on any `securitypolicyviolation`. Run it
only while `~/.swarm/swarm-data/TRIAL_RUNNING` is absent.

Attaching the artifact to tagged GitHub Releases is a follow-up in the release
workflow (CI already uploads it per run).
