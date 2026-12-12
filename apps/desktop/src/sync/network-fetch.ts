/**
 * #pqr5yrq9: the sync's HTTP requests, so they can be given up when the network they went into is
 * known to be gone (the live socket stopped answering, the machine woke, the socket came back).
 *
 * A request sent just before a sleep, or while the network dropped every packet, has no answer
 * coming: its connection is half-open, and fetch has no time limit of its own short of minutes.
 * The sync round waiting on it holds every later round. Given up, the round fails and the next one
 * (the socket's reconnect starts one) goes out on a fresh connection.
 *
 * Only a request still waiting for its response is given up; once the response has begun, its
 * body (a blob download) is left to finish.
 */
export interface NetworkFetch {
  fetch: typeof fetch;
  /** Give up every request still waiting for its response; returns how many. */
  abortWaiting(): number;
}

/** Named like fetch's own abort, so the sync host reads it as offline (not as an error to show). */
export class NetworkLostError extends Error {
  readonly code = "network_lost";
  constructor() {
    super("network_lost");
    this.name = "AbortError";
  }
}

export function createNetworkFetch(base: typeof fetch = (input, init) => globalThis.fetch(input, init)): NetworkFetch {
  const waiting = new Set<AbortController>();
  const wrapped = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const controller = new AbortController();
    const signal = init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
    waiting.add(controller);
    try {
      return await base(input, { ...init, signal });
    } catch (error) {
      if (controller.signal.aborted && !init?.signal?.aborted) throw new NetworkLostError();
      throw error;
    } finally {
      waiting.delete(controller);
    }
  }) as typeof fetch;
  return {
    fetch: wrapped,
    abortWaiting() {
      const count = waiting.size;
      for (const controller of [...waiting]) controller.abort();
      waiting.clear();
      return count;
    },
  };
}
