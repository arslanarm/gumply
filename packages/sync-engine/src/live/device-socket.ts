/**
 * The device's single `/api/ws` connection, as live sessions use it (`plan/sync-live` §15.2.1).
 * The desktop implements it over `ws` with auth headers; the browser Worker over a
 * WebSocket with a one-time ticket (#rhvuk939).
 */
export interface DeviceSocket {
  /** Send one binary WebSocket frame. Returns false when the socket is not open. */
  sendBinary(data: Uint8Array): boolean;
  /** Subscribe to binary frames; returns an unsubscribe function. */
  onBinary(listener: (data: Uint8Array) => void): () => void;
  /** Open, with `reconnected` true after the first successful connection. */
  onOpen(listener: (reconnected: boolean) => void): () => void;
  /** The socket went down (closed or a transient rejection); a poll may start. */
  onDown(listener: () => void): () => void;
  /** Terminal: no reconnect (signed out, not allowlisted, device removed). */
  onStop(listener: () => void): () => void;
  /** A real close with its WebSocket close code and reason. */
  onClose(listener: (code: number, reason: string) => void): () => void;
  isOpen(): boolean;
  /** Test/transport seam: drop the connection as a network failure would (the reconnect follows). */
  drop(): void;
  /** Test seam: keep the connection down (no reconnect) until called with false. */
  holdDown?(on: boolean): void;
  stop(): void;
}
