/**
 * B6: turn a zip or a folder into a **new** browser vault, then make it active.
 * Nothing is added to the vault registry until the import succeeds; a failure
 * (quota, zip-slip) removes the half-made OPFS directory.
 */
import { importEntries, importZip, type ImportResult, type ImportFileEntry } from "./import-archive.js";
import { createOpfsVaultSink, opfsImportSupported } from "./opfs-vault-sink.js";
import { createVault, newVaultId, setActiveVault, type BrowserVault } from "./vaults.js";

export interface ImportOutcome {
  vault: BrowserVault;
  result: ImportResult;
}

export class ImportError extends Error {
  constructor(
    message: string,
    readonly code: "quota" | "unsupported" | "failed" | "cleanup",
  ) {
    super(message);
  }
}

function streamOf(file: Blob): AsyncIterable<Uint8Array> {
  if (typeof file.stream !== "function") {
    return (async function* () {
      yield new Uint8Array(await file.arrayBuffer());
    })();
  }
  return (async function* () {
    const reader = (file.stream() as ReadableStream<Uint8Array>).getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        if (value && value.length > 0) yield value;
      }
    } finally {
      reader.releaseLock();
    }
  })();
}

function nameWithoutExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return (dot > 0 ? name.slice(0, dot) : name) || "Imported vault";
}

/** The chosen folder's name for the new vault (the first path segment). */
export function vaultNameFromPaths(paths: readonly string[], fallback = "Imported vault"): string {
  for (const path of paths) {
    const first = path.split("/").filter(Boolean)[0];
    if (first) return first;
  }
  return fallback;
}

function mapError(error: unknown): ImportError {
  const name = (error as { name?: string } | null)?.name ?? "";
  const message = error instanceof Error ? error.message : String(error);
  if (name === "QuotaExceededError" || /quota/i.test(message)) return new ImportError("Not enough browser storage for this vault.", "quota");
  return new ImportError(message, "failed");
}

async function importIntoNewVault(name: string, run: (sink: Awaited<ReturnType<typeof createOpfsVaultSink>>) => Promise<ImportResult>): Promise<ImportOutcome> {
  if (!opfsImportSupported()) throw new ImportError("This browser cannot create a vault (no OPFS).", "unsupported");
  const id = newVaultId();
  const sink = await createOpfsVaultSink(id);
  try {
    const result = await run(sink);
    const vault = createVault(name, { id });
    setActiveVault(id);
    return { vault, result };
  } catch (error) {
    try {
      await sink.abort();
    } catch {
      throw new ImportError("Import failed and part of it may remain in browser storage.", "cleanup");
    }
    throw mapError(error);
  }
}

export function importVaultFromZip(file: File): Promise<ImportOutcome> {
  return importIntoNewVault(nameWithoutExtension(file.name), (sink) => importZip(streamOf(file), sink));
}

/** `files` are from `<input webkitdirectory>`; strip the chosen folder's name. */
export function importVaultFromFiles(files: File[], name?: string): Promise<ImportOutcome> {
  const relatives = files.map((file) => (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name);
  const vaultName = name ?? vaultNameFromPaths(relatives, files[0] ? nameWithoutExtension(files[0].name) : "Imported vault");
  const entries = (async function* (): AsyncGenerator<ImportFileEntry> {
    for (let index = 0; index < files.length; index += 1) {
      const parts = relatives[index]!.split("/").filter(Boolean);
      const path = (parts.length > 1 ? parts.slice(1) : parts).join("/");
      yield { path, chunks: streamOf(files[index]!) };
    }
  })();
  return importIntoNewVault(vaultName, (sink) => importEntries(entries, sink));
}
