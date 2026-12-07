/**
 * Sync spike: a minimal two-device session model, on real files and a real Yjs doc.
 *
 * It is deliberately small: one page, block-level diffs, a history folder and a
 * conflict copy. Enough to prove the phase-0 semantics of plan/sync §3.2.1,
 * §3.2.3 and §3.2.4 without the production file store.
 */
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Editor } from "@tiptap/core";
import * as Y from "yjs";
import { prosemirrorToYDoc, yDocToProsemirrorJSON } from "y-prosemirror";
import type { Node as PMNode } from "@tiptap/pm/model";
import { makeEditor, readMarkdown } from "./editor.js";

const FILE_NAME = "Page.md";

function yPlainText(node: Y.XmlElement | Y.XmlText): string {
  return node.toString().replace(/<[^>]+>/g, "");
}

function blockPlain(block: string): string {
  return block.replace(/[*_`#>\\]/g, "").replace(/\s+/g, " ").trim();
}

/** Top-level blocks of a simple page (blank-line separated). */
export function blocks(markdown: string): string[] {
  return markdown.replace(/\n+$/, "").split(/\n{2,}/);
}

export interface DiffResult {
  /** Every changed block could be mapped onto the opened document. */
  mapped: boolean;
  changed: number;
}

/**
 * Apply the block-level differences between `base` and `local` to the Y document
 * as edits. A different block count (or a block no node matches) is unmappable.
 */
export function applyDiff(ydoc: Y.Doc, base: string, local: string): DiffResult {
  const from = blocks(base);
  const to = blocks(local);
  if (from.length !== to.length) return { mapped: false, changed: 0 };
  const fragment = ydoc.getXmlFragment("prosemirror");
  const changed: Array<[number, string]> = [];
  for (let i = 0; i < from.length; i += 1) {
    if (from[i] === to[i]) continue;
    changed.push([i, to[i]!]);
  }
  // A block maps only if its base text is found in the document exactly once.
  const targets: Array<[Y.XmlText, string]> = [];
  for (const [index, replacement] of changed) {
    const baseBlock = from[index]!;
    const want = blockPlain(baseBlock);
    let found: Y.XmlElement | null = null;
    for (let j = 0; j < fragment.length; j += 1) {
      const child = fragment.get(j);
      if (!(child instanceof Y.XmlElement)) continue;
      if (child.nodeName !== "paragraph" && child.nodeName !== "heading") continue;
      if (blockPlain(yPlainText(child)) !== want) continue;
      if (found) return { mapped: false, changed: 0 };
      found = child;
    }
    if (!found) return { mapped: false, changed: 0 };
    const text = found.get(found.length - 1);
    if (!(text instanceof Y.XmlText)) return { mapped: false, changed: 0 };
    targets.push([text, replacement]);
  }
  for (const [text, replacement] of targets) {
    text.delete(0, text.length);
    text.insert(0, replacement);
  }
  return { mapped: true, changed: changed.length };
}

/** One device: its vault file, history, Y state and editor serializer. */
export class Device {
  readonly vault: string;
  readonly userData: string;
  readonly file: string;
  private readonly syncDir: string;
  private readonly historyDir: string;
  private readonly ydocPath: string;
  private editor: Editor;
  private doc: PMNode;
  private ydoc: Y.Doc;
  private lastWritten = "";

  constructor(root: string, readonly name: string) {
    this.vault = join(root, name, "vault");
    this.userData = join(root, name, "userData");
    this.file = join(this.vault, FILE_NAME);
    this.syncDir = join(this.userData, "sync", "vault-test");
    this.historyDir = join(this.vault, ".gumply", "history");
    this.ydocPath = join(this.syncDir, "page.ydoc");
    this.editor = null as unknown as Editor;
    this.doc = null as unknown as PMNode;
    this.ydoc = new Y.Doc();
  }

  async setup(base: string): Promise<void> {
    await mkdir(this.vault, { recursive: true });
    await mkdir(this.syncDir, { recursive: true });
    await mkdir(this.historyDir, { recursive: true });
    await this.write(base);
    this.openFrom(base);
    await this.persistYDoc();
  }

  private openFrom(markdown: string): void {
    this.editor = makeEditor(markdown);
    this.doc = this.editor.state.doc;
    this.ydoc = prosemirrorToYDoc(this.doc, "prosemirror");
  }

  read(): Promise<string> {
    return readFile(this.file, "utf8");
  }

  async write(bytes: string): Promise<void> {
    await writeFile(this.file, bytes);
    this.lastWritten = bytes;
  }

  /** Simulate the editor's open: build the Y session from the file. */
  startSession(): void {
    this.openFrom(this.lastWritten);
  }

  /** A second device joining: start from the first device's session state, not its own doc. */
  adoptSession(from: Device): void {
    this.ydoc = new Y.Doc();
    Y.applyUpdate(this.ydoc, Y.encodeStateAsUpdate(from.ydocument));
  }

  /**
   * Join from this device's file. If it differs from the base: history first, then
   * the diff as edits; an unmappable file becomes a conflict copy and joins clean.
   */
  async join(base: string): Promise<{ joinedClean: boolean; conflict?: string }> {
    const local = await this.read();
    if (local === base) return { joinedClean: true };
    await this.history(local);
    const diff = applyDiff(this.ydoc, base, local);
    if (diff.mapped) return { joinedClean: true };
    const conflict = await this.conflictCopy(local);
    await this.persistYDoc();
    return { joinedClean: false, conflict };
  }

  /** The page as this device would save it now. */
  serialize(): string {
    const json = yDocToProsemirrorJSON(this.ydoc, "prosemirror");
    return readMarkdown(this.editor, this.editor.schema.nodeFromJSON(json));
  }

  async save(): Promise<string> {
    const bytes = this.serialize();
    await this.write(bytes);
    await this.persistYDoc();
    return bytes;
  }

  /** Outside Gumply: bytes hit the disk. History first, then map or conflict. */
  async outsideEdit(bytes: string): Promise<{ mapped: boolean; conflict?: string }> {
    await writeFile(this.file, bytes);
    await this.history(bytes);
    const diff = applyDiff(this.ydoc, this.lastWritten, bytes);
    if (diff.mapped) {
      this.lastWritten = bytes;
      await this.persistYDoc();
      return { mapped: true };
    }
    const conflict = await this.conflictCopy(bytes);
    return { mapped: false, conflict };
  }

  async history(bytes: string): Promise<string> {
    const stamp = `${Date.now()}-${(await readdir(this.historyDir)).length}`;
    const path = join(this.historyDir, `${stamp}.md`);
    await writeFile(path, bytes);
    return path;
  }

  async historyVersions(): Promise<string[]> {
    return readdir(this.historyDir);
  }

  private async conflictCopy(bytes: string): Promise<string> {
    const path = join(this.vault, `Page (conflict ${this.name}).md`);
    await writeFile(path, bytes);
    return path;
  }

  private async persistYDoc(): Promise<void> {
    await writeFile(this.ydocPath, Y.encodeStateAsUpdate(this.ydoc));
  }

  async yDocExists(): Promise<boolean> {
    try {
      await readFile(this.ydocPath);
      return true;
    } catch {
      return false;
    }
  }

  async endSession(): Promise<void> {
    await rm(this.ydocPath, { force: true });
  }

  get ydocument(): Y.Doc {
    return this.ydoc;
  }
}

/** Exchange the whole Y state both ways (stands in for the relay). */
export function sync(a: Device, b: Device): void {
  const ua = Y.encodeStateAsUpdate(a.ydocument);
  const ub = Y.encodeStateAsUpdate(b.ydocument);
  Y.applyUpdate(a.ydocument, ub);
  Y.applyUpdate(b.ydocument, ua);
}
