import { Fragment, type Node as PMNode, type Schema } from "@tiptap/pm/model";
import { Step, StepMap, StepResult, type Mappable } from "@tiptap/pm/transform";
import type { Transaction } from "@tiptap/pm/state";

type Patch = Record<string, unknown>;

/**
 * #acx8dmzx: many node attribute changes as one step.
 *
 * One `setNodeMarkup` per node is one step per node, and each step copies the arrays of
 * children along its path and keeps the whole document it made: on a page of 25,000
 * paragraphs that is quadratic in time and memory (minutes and gigabytes to open a 1 MB
 * page). This step applies every change at once, rebuilding only the nodes on the changed
 * paths. Like ProseMirror's own attribute steps it moves nothing: its map is empty, so every
 * position (the selection, list numbering, decorations, history) maps to itself.
 */
export class AttrsStep extends Step {
  /** `patches`: node position → the attributes to set on that node, positions ascending. */
  constructor(readonly patches: ReadonlyArray<readonly [number, Patch]>) {
    super();
  }

  apply(doc: PMNode): StepResult {
    let next = 0;
    const positions = this.patches;
    let failed = false;
    const rebuild = (node: PMNode, start: number): Fragment => {
      const children: PMNode[] = [];
      let changed = false;
      node.content.forEach((child, offset) => {
        const at = start + offset;
        const end = at + child.nodeSize;
        // A patch that falls inside no node boundary (a stale position) fails the step.
        while (next < positions.length && positions[next]![0] < at) {
          failed = true;
          next += 1;
        }
        if (next >= positions.length || positions[next]![0] >= end) {
          children.push(child);
          return;
        }
        if (child.isLeaf && positions[next]![0] !== at) {
          // Inside a text or leaf node: no node starts there.
          failed = true;
          while (next < positions.length && positions[next]![0] < end) next += 1;
          children.push(child);
          return;
        }
        let attrs = child.attrs;
        if (positions[next]![0] === at) {
          attrs = { ...child.attrs, ...positions[next]![1] };
          next += 1;
        }
        const content = next < positions.length && positions[next]![0] < end ? rebuild(child, at + 1) : child.content;
        children.push(child.type.create(attrs, content, child.marks));
        changed = true;
      });
      return changed ? Fragment.fromArray(children) : node.content;
    };
    try {
      const content = rebuild(doc, 0);
      if (failed || next < positions.length) return StepResult.fail("attrs_step_position");
      return StepResult.ok(doc.copy(content));
    } catch (error) {
      return StepResult.fail(error instanceof Error ? error.message : "attrs_step_invalid");
    }
  }

  override getMap(): StepMap {
    return StepMap.empty;
  }

  invert(doc: PMNode): Step {
    return new AttrsStep(
      this.patches.map(([pos, patch]) => {
        const node = doc.nodeAt(pos);
        const old: Patch = {};
        for (const key of Object.keys(patch)) old[key] = node?.attrs[key] ?? null;
        return [pos, old] as const;
      }),
    );
  }

  map(mapping: Mappable): Step | null {
    const mapped: Array<readonly [number, Patch]> = [];
    for (const [pos, patch] of this.patches) {
      const result = mapping.mapResult(pos, 1);
      if (!result.deletedAfter) mapped.push([result.pos, patch]);
    }
    return mapped.length ? new AttrsStep(mapped.sort((a, b) => a[0] - b[0])) : null;
  }

  override toJSON(): { stepType: string; patches: Array<[number, Patch]> } {
    return { stepType: "gumplyAttrs", patches: this.patches.map(([pos, patch]) => [pos, patch]) };
  }

  static override fromJSON(_schema: Schema, json: { patches?: unknown }): AttrsStep {
    if (!Array.isArray(json.patches)) throw new RangeError("Invalid input for AttrsStep.fromJSON");
    return new AttrsStep(json.patches as Array<[number, Patch]>);
  }
}

Step.jsonID("gumplyAttrs", AttrsStep);

/** Collects attribute changes against one document, then applies them as one `AttrsStep`. */
export class AttrBatch {
  private readonly patches = new Map<number, Patch>();

  constructor(readonly doc: PMNode) {}

  /** Change some attributes of the node at `pos` in `doc` (patches to one node merge). */
  set(pos: number, patch: Patch): void {
    this.patches.set(pos, { ...this.patches.get(pos), ...patch });
  }

  /** `doc` with every change applied, without a transaction (before a view exists); null if nothing changes or the step fails. */
  stamped(): PMNode | null {
    if (this.patches.size === 0) return null;
    return new AttrsStep([...this.patches].sort((a, b) => a[0] - b[0])).apply(this.doc).doc;
  }

  /** Apply every change to `tr` in one step; `tr.doc` must still be `doc`. False when there is nothing to do. */
  apply(tr: Transaction): boolean {
    if (this.patches.size === 0) return false;
    if (tr.doc !== this.doc) return false;
    const patches = [...this.patches].sort((a, b) => a[0] - b[0]);
    tr.step(new AttrsStep(patches));
    return true;
  }
}
