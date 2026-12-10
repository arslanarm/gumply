export { Buffer } from "./browser-buffer.js";

export const process = {
  env: {},
  pid: 1,
  platform: "darwin",
  execPath: "gumply",
  version: "v20.0.0",
  cwd: () => "/",
  nextTick: (callback, ...args) => setTimeout(() => callback(...args), 0),
};

export const setImmediate = (callback, ...args) => setTimeout(() => callback(...args), 0);
