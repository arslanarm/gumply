/**
 * #ibh3fiyu: the fuzz sees the order the session sends in. Merged into the resume's whole state
 * (as before the fix), the edits made while waiting for the room lose items or typed words on these
 * seeds (each loses something in at least one client order); sent on their own first, the same seeds
 * lose nothing (live-list-wait-fuzz-*.test.ts).
 */
import { defineListFuzz } from "./support/list-fuzz.js";

defineListFuzz(true, "wait", [9, 11, 12, 17, 30, 39], { merged: true, expectLoss: true });
