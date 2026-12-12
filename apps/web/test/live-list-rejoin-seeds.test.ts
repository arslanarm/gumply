/**
 * #qbhjkdc5 review: rejoin seeds past the regular 600 that once lost an item. A whole state after a
 * rejoin named deletes the other device had only learned from this one; read as its own move of the
 * same item, they made this device take back the last copy as a duplicate.
 */
import { defineListFuzz } from "./support/list-fuzz.js";

defineListFuzz(false, "rejoin", [1143, 1464, 3112]);
