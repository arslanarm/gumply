/**
 * #2cfkvgw7: what a live page's editor reports of its room doc when it leaves.
 */
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { pageTextHash, parseLeftReport, roomTextKey } from "@gumply/sync-engine/live/live-stamp";
import { leftReportOf } from "../src/editor/live/left-report.js";
import { sha256Hex } from "../src/editor/raw-markdown/sha256.js";

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const text = (doc: Y.Doc) => doc.getText("t").toString();

describe("leftReportOf", () => {
  it("gives the doc's state vector and the hash of its text, as main reads them", () => {
    const doc = new Y.Doc();
    doc.getText("t").insert(0, "\r\nOne.\r\n\r\nTwo.\n\n");
    const report = leftReportOf(doc, text, b64)!;
    expect(report).toEqual({ v: 1, sv: b64(Y.encodeStateVector(doc)), hash: sha256Hex(roomTextKey(text(doc))) });
    expect(parseLeftReport(report)).toEqual({ sv: Y.encodeStateVector(doc), hash: report.hash });
  });

  it("gives none for a text the editor can't write, said as a code, and leaving goes on", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(leftReportOf(new Y.Doc(), () => { throw new TypeError("unwritable"); }, b64)).toBeUndefined();
      expect(warn.mock.calls).toEqual([["[live] live_left_report_failed:TypeError"]]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("#5tuxvscu: main's hash of the page file", () => {
  it("is the left report's hash when the file is the text the editor wrote (with its properties)", () => {
    const doc = new Y.Doc();
    doc.getText("t").insert(0, "One.\n\nTwo.");
    const report = leftReportOf(doc, text, b64)!;
    const file = new TextEncoder().encode("---\ntags: [a]\n---\n\r\nOne.\r\n\r\nTwo.\n");
    expect(pageTextHash(file)).toBe(report.hash);
    expect(pageTextHash(new TextEncoder().encode("---\ntags: [a]\n---\nOne.\n\nTwo, changed.\n"))).not.toBe(report.hash);
  });
});
