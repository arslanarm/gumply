/** Browser entry: the platform-free engine plus a WebCrypto/fflate platform installer. */
export * from "./core.js";
export { installBrowserPlatform, browserBlobIdHasher, type BrowserPlatformParts } from "./browser-platform.js";
