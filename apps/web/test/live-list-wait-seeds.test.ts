/**
 * #yhhzq4i4: wait-mode seeds past the regular range that once sent an item to the end of the page.
 * Seed 3845 (B lower): A's Tab put y4 in y2's sublist, which B's Shift+Tab took away; the rescue
 * waited for the updates to go quiet, and meanwhile B's next Tab deleted y2's item too, the place
 * it had noted. y4 went to the end note instead of back into the list that was still there.
 */
import { defineListFuzz } from "./support/list-fuzz.js";

defineListFuzz(true, "wait", [3845]);
defineListFuzz(false, "wait", [3845]);
