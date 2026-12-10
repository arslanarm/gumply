import { afterEach, describe, expect, it, vi } from "vitest";
import { ExportCancelledError, streamExportDownload } from "../src/api/file-service-worker.js";

/** B5: the SW download is credit-paced, and a cancel rejects (no recordExport). */

interface Harness {
  port?: MessagePort;
  sent: Uint8Array[];
}

function installServiceWorker(): Harness {
  const harness: Harness = { sent: [] };
  const controller = {
    postMessage: (_message: unknown, transfer: MessagePort[]) => {
      const port = transfer[0]!;
      harness.port = port;
      port.onmessage = (event: MessageEvent) => {
        const data = event.data as { chunk?: ArrayBuffer };
        if (data.chunk) harness.sent.push(new Uint8Array(data.chunk));
      };
      port.postMessage({ ready: true });
    },
  };
  vi.stubGlobal("navigator", { serviceWorker: { controller } });
  vi.stubGlobal("window", { location: { assign: () => undefined } });
  return harness;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("B5: streaming download backpressure", () => {
  it("sends one chunk per SW credit and never runs ahead", async () => {
    const harness = installServiceWorker();
    let finished = false;
    const pending = streamExportDownload("vault.zip", async (write) => {
      for (let index = 0; index < 5; index += 1) await write(new Uint8Array([index]));
    }).then(() => {
      finished = true;
    });
    await flush();
    expect(harness.port).toBeDefined();

    harness.port!.postMessage({ pull: true });
    await flush();
    expect(harness.sent).toHaveLength(1);
    harness.port!.postMessage({ pull: true });
    harness.port!.postMessage({ pull: true });
    await flush();
    expect(harness.sent).toHaveLength(3);
    await flush();
    expect(finished).toBe(false); // no credit for chunks 4 and 5 yet

    harness.port!.postMessage({ pull: true });
    harness.port!.postMessage({ pull: true });
    await pending;
    await flush();
    expect(harness.sent).toHaveLength(5);
    expect(harness.sent.map((chunk) => chunk[0])).toEqual([0, 1, 2, 3, 4]);
  });

  it("rejects with ExportCancelledError when the download is cancelled", async () => {
    const harness = installServiceWorker();
    const pending = streamExportDownload("vault.zip", async (write) => {
      for (let index = 0; index < 5; index += 1) await write(new Uint8Array([index]));
    });
    await flush();
    harness.port!.postMessage({ pull: true });
    await flush();
    harness.port!.postMessage({ cancelled: true });
    await expect(pending).rejects.toBeInstanceOf(ExportCancelledError);
  });

  it("refuses without a controlling Service Worker", async () => {
    vi.stubGlobal("navigator", { serviceWorker: { controller: null } });
    await expect(streamExportDownload("vault.zip", async () => undefined)).rejects.toThrow(/No file Service Worker/);
  });
});
