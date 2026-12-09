/** Drop-in `node:stream` `Readable`, delegated to the configured platform. */
import type { Readable as NodeReadable } from "node:stream";
import { platform } from "./platform.js";

/** Type alias so `Readable` keeps working in type position. */
export type Readable = NodeReadable;

export interface EngineStream {
  from: typeof NodeReadable.from;
  fromWeb: typeof NodeReadable.fromWeb;
}

export const Readable = {
  from: ((iterable: Iterable<unknown>, options?: object) =>
    platform().stream.from(iterable, options)) as typeof NodeReadable.from,
  fromWeb: ((stream: unknown) => platform().stream.fromWeb(stream as never)) as typeof NodeReadable.fromWeb,
};
