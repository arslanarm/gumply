/**
 * The one `BrowserAuth` and key store for this tab. "Shared computer" is kept
 * in sessionStorage (survives the redirect, dies with the tab) and selects the
 * memory token/key stores and the no-offline_access scopes.
 */
import { authConfig } from "./auth-config.js";
import { BrowserAuth } from "./browser-auth.js";
import { createIndexedDbTokenStore, createMemoryTokenStore } from "./browser-token-store.js";
import type { BrowserTokenStore } from "./browser-auth.js";
import { createIndexedDbKeyStore, createMemoryKeyStore, type BrowserKeyStore } from "./browser-keys.js";

const SHARED_KEY = "gumply:shared-computer";

export function setSharedComputer(value: boolean): void {
  if (value) sessionStorage.setItem(SHARED_KEY, "1");
  else sessionStorage.removeItem(SHARED_KEY);
}

export function isSharedComputer(): boolean {
  return sessionStorage.getItem(SHARED_KEY) === "1";
}

let auth: BrowserAuth | null = null;
let tokenStore: BrowserTokenStore | null = null;
let keys: BrowserKeyStore | null = null;

export function browserTokenStore(): BrowserTokenStore {
  tokenStore ??= isSharedComputer() ? createMemoryTokenStore() : createIndexedDbTokenStore();
  return tokenStore;
}

export function browserAuth(): BrowserAuth {
  if (auth) {
    return auth;
  }
  const config = authConfig();
  auth = new BrowserAuth({
    issuer: config.issuer,
    clientId: config.clientId,
    redirectUri: `${window.location.origin}/auth/callback`,
    store: browserTokenStore(),
    sharedComputer: isSharedComputer(),
  });
  return auth;
}

let callbackPromise: Promise<Awaited<ReturnType<BrowserAuth["handleCallback"]>>> | null = null;
let callbackSearch: string | null = null;

/** Memoized so React StrictMode's double effect cannot consume the attempt twice. */
export function completeBrowserSignIn(search: string): Promise<Awaited<ReturnType<BrowserAuth["handleCallback"]>>> {
  if (callbackPromise && callbackSearch === search) return callbackPromise;
  callbackSearch = search;
  callbackPromise = browserAuth()
    .handleCallback(search)
    .catch((error: unknown) => {
      callbackPromise = null;
      callbackSearch = null;
      throw error;
    });
  return callbackPromise;
}

export function browserKeyStore(): BrowserKeyStore {
  keys ??= isSharedComputer() ? createMemoryKeyStore() : createIndexedDbKeyStore();
  return keys;
}

/** Tests only: drop the singletons so a new mode can be exercised. */
export function resetBrowserAuthSessionForTest(): void {
  auth = null;
  tokenStore = null;
  keys = null;
}
