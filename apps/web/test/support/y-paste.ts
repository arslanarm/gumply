/**
 * #dpvgzfnx: one local edit that pastes two blocks of the same text over one list line: it deletes
 * the old block and makes two new ones with that text, by Yjs id in a single transaction.
 *
 * y-prosemirror's diff reuses the old element when a plain ProseMirror replace keeps an identical
 * first block, so the edit is applied on the Y doc the binding mirrors, in the shape a paste gives.
 */
import * as Y from "yjs";

const textOf = (element: Y.XmlElement): string =>
  element.toArray().map((child) => (child instanceof Y.XmlText ? child.toString() : child instanceof Y.XmlElement ? textOf(child) : "")).join("");

function findListItem(node: Y.XmlFragment | Y.XmlElement, text: string): Y.XmlElement | null {
  for (const child of node.toArray()) {
    if (!(child instanceof Y.XmlElement)) continue;
    if (child.nodeName === "listItem" && textOf(child) === text) return child;
    const found = findListItem(child, text);
    if (found) return found;
  }
  return null;
}

function listItemWith(text: string): Y.XmlElement {
  const paragraph = new Y.XmlElement("paragraph");
  paragraph.insert(0, [new Y.XmlText(text)]);
  const item = new Y.XmlElement("listItem");
  item.insert(0, [paragraph]);
  return item;
}

/** Returns false when there is no list item with that text. */
export function pasteTwoOver(doc: Y.Doc, text: string): boolean {
  const item = findListItem(doc.getXmlFragment("prosemirror"), text);
  if (!item) return false;
  const list = item.parent;
  if (!(list instanceof Y.XmlElement) || (list.nodeName !== "orderedList" && list.nodeName !== "bulletList")) return false;
  const index = list.toArray().indexOf(item);
  doc.transact(() => {
    list.delete(index, 1);
    list.insert(index, [listItemWith(text), listItemWith(text)]);
  });
  return true;
}
