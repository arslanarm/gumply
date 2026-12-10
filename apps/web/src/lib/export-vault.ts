/**
 * B5: export the browser vault as a streamed `.zip` (plan/web-app §4).
 *
 * The file list comes from the Worker (`/api/export/manifest`) and each file's
 * raw bytes from `/api/export/file`, so the zip holds what the engine holds —
 * byte for byte — including `.trash/` and (optionally) `.gumply/history/`.
 * Writes to `showSaveFilePicker` when available; otherwise it falls back to a
 * Blob download (that fallback does hold the zip in memory).
 */
import { isExportablePath, streamZip, type ExportFileRef } from "./export-zip.js";
import { recordExport } from "./export-reminder.js";
import { canStreamExportDownload, ExportCancelledError, streamExportDownload } from "../api/file-service-worker.js";

/** fflate has no ZIP64: refuse beyond the plain-zip limits up front. */
export const MAX_ZIP_ENTRIES = 65535;
export const MAX_ZIP_BYTES = 0xffffffff;
/** Above this, the no-Service-Worker Blob fallback warns (lead's 200 MB line). */
export const NO_STREAM_WARNING_BYTES = 200 * 1024 * 1024;

/** True when the vault is too big to fall back to an in-memory Blob quietly. */
export function shouldWarnUnstreamed(totalBytes: number, streamingAvailable: boolean): boolean {
  return !streamingAvailable && totalBytes > NO_STREAM_WARNING_BYTES;
}

export class ExportError extends Error {
  constructor(
    message: string,
    readonly code: "zip64",
  ) {
    super(message);
  }
}

export interface ZipWriter {
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
  /** Discard a partial file (a failed stream). */
  abort?: () => Promise<void>;
}

export interface ExportOptions {
  includeHistory: boolean;
  /** `/api/...` through the engine; defaults to the browser Worker transport. */
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  /** Save somewhere streaming; `null` = the user cancelled; undefined = download. */
  createWriter?: (suggestedName: string) => Promise<ZipWriter | null | undefined>;
  download?: (blob: Blob, name: string) => void;
  /** Injected for the tests (filename and export time). */
  now?: number;
  /** Called when the export falls back to an in-memory Blob for a large vault. */
  onWarning?: (code: "no-stream") => void;
}

export type ExportResult = "exported" | "cancelled";

export function exportFilename(now: number): string {
  return `gumply-vault-${new Date(now).toISOString().slice(0, 10)}.zip`;
}

async function defaultCreateWriter(name: string): Promise<ZipWriter | null | undefined> {
  const picker = (globalThis as { showSaveFilePicker?: (options: unknown) => Promise<{ createWritable: () => Promise<{ write: (chunk: Uint8Array) => Promise<void>; close: () => Promise<void>; abort: () => Promise<void> }> }> }).showSaveFilePicker;
  if (typeof picker !== "function") return undefined;
  try {
    const handle = await picker({
      suggestedName: name,
      types: [{ description: "Zip archive", accept: { "application/zip": [".zip"] } }],
    });
    const writable = await handle.createWritable();
    return { write: (chunk) => writable.write(chunk), close: () => writable.close(), abort: () => writable.abort() };
  } catch (error) {
    if ((error as { name?: string } | null)?.name === "AbortError") return null;
    throw error;
  }
}

function defaultDownload(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    anchor.rel = "noopener";
    anchor.click();
  } finally {
    // Give the browser a tick to start the download.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}

/** Export the vault; resolves `cancelled` when the user closes the save dialog. */
export async function exportVault(options: ExportOptions): Promise<ExportResult> {
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const name = exportFilename(options.now ?? Date.now());

  const manifestResponse = await fetchImpl("/api/export/manifest");
  if (!manifestResponse.ok) throw new Error(`Export manifest failed (${manifestResponse.status})`);
  const manifest = (await manifestResponse.json()) as { files: ExportFileRef[] };
  const files = manifest.files.filter((file) => isExportablePath(file.path, options.includeHistory));
  const totalBytes = files.reduce((sum, file) => sum + (Number.isFinite(file.size) ? file.size : 0), 0);
  // Zip header bytes too: 30 + 46 + 2×name per entry, so the last offset can't
  // overflow the 32-bit ZIP limit silently.
  const headerBytes = files.reduce((sum, file) => sum + 30 + 46 + 2 * new TextEncoder().encode(file.path).length, 0);
  if (files.length > MAX_ZIP_ENTRIES || totalBytes + headerBytes > MAX_ZIP_BYTES) {
    throw new ExportError("This vault is too large for a .zip export (over 65,535 files or 4 GB).", "zip64");
  }

  async function* entries(): AsyncGenerator<{ path: string; data: Uint8Array }> {
    for (const file of files) {
      const response = await fetchImpl(`/api/export/file?path=${encodeURIComponent(file.path)}`);
      if (!response.ok) throw new Error(`Export failed for ${file.path} (${response.status})`);
      yield { path: file.path, data: new Uint8Array(await response.arrayBuffer()) };
    }
  }

  const writer = await (options.createWriter ?? defaultCreateWriter)(name);
  if (writer === null) return "cancelled";
  if (writer) {
    try {
      await streamZip(entries(), (chunk) => writer.write(chunk));
      await writer.close();
    } catch (error) {
      await writer.abort?.().catch(() => undefined);
      throw error;
    }
  } else if (canStreamExportDownload()) {
    // Stream through the SW so the fallback (Firefox/Safari) never buffers.
    try {
      await streamExportDownload(name, (write) => streamZip(entries(), (chunk) => write(chunk)));
    } catch (error) {
      if (error instanceof ExportCancelledError) return "cancelled";
      throw error;
    }
  } else {
    if (shouldWarnUnstreamed(totalBytes, false)) options.onWarning?.("no-stream");
    const chunks: Uint8Array[] = [];
    await streamZip(entries(), (chunk) => {
      chunks.push(chunk);
    });
    (options.download ?? defaultDownload)(new Blob(chunks as BlobPart[], { type: "application/zip" }), name);
  }
  recordExport(options.now ?? Date.now());
  return "exported";
}
