/**
 * Sync spike check 1 over the byte fixture corpus: every page opens, gets one far
 * edit, and comes back byte-for-byte on both devices.
 */
import { beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { prosemirrorToYDoc, yDocToProsemirrorJSON } from "y-prosemirror";
import { makeEditor, readMarkdown, setupDom } from "./support/editor.js";
import { byteFixturePages } from "./fixtures/byte-corpus.js";

beforeAll(() => setupDom());

function yPlainText(node: Y.XmlElement | Y.XmlText): string {
  return node.toString().replace(/<[^>]+>/g, "");
}

function editTargetInY(doc: Y.Doc, text: string): void {
  const fragment = doc.getXmlFragment("prosemirror");
  const walk = (node: Y.XmlFragment | Y.XmlElement): boolean => {
    for (let i = 0; i < node.length; i += 1) {
      const child = node.get(i);
      if (!(child instanceof Y.XmlElement)) continue;
      if (child.nodeName === "paragraph" && yPlainText(child).includes("Target paragraph.")) {
        const last = child.get(child.length - 1);
        if (last instanceof Y.XmlText) {
          last.insert(last.length, text);
          return true;
        }
      }
      if (walk(child)) return true;
    }
    return false;
  };
  if (!walk(fragment)) throw new Error("no Target paragraph. block");
}

const PAGES = byteFixturePages();

describe("sync spike check 1: every fixture page is byte-exact, on both devices", () => {
  for (const [name, raw] of PAGES) {
    it(name, () => {
      // The serializer writes no final newline; fixture pages end with one.
      const page = raw.replace(/\n$/, "");
      const editor = makeEditor(page);
      expect(readMarkdown(editor)).toBe(page);

      const baseY = prosemirrorToYDoc(editor.state.doc, "prosemirror");
      const peerA = new Y.Doc();
      const peerB = new Y.Doc();
      Y.applyUpdate(peerA, Y.encodeStateAsUpdate(baseY));
      Y.applyUpdate(peerB, Y.encodeStateAsUpdate(baseY));
      editTargetInY(peerA, " X");
      Y.applyUpdate(peerB, Y.encodeStateAsUpdate(peerA));
      Y.applyUpdate(peerA, Y.encodeStateAsUpdate(peerB));

      const schema = editor.schema;
      const docA = schema.nodeFromJSON(yDocToProsemirrorJSON(peerA, "prosemirror"));
      const docB = schema.nodeFromJSON(yDocToProsemirrorJSON(peerB, "prosemirror"));
      const bytesA = readMarkdown(editor, docA);
      const bytesB = readMarkdown(editor, docB);
      const expected = page.replace("Target paragraph.", "Target paragraph. X");
      expect(bytesA).toBe(expected);
      expect(bytesB).toBe(expected);
    });
  }
});
