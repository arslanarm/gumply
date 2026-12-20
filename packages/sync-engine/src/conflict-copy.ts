/**
 * Re-exported from `@gumply/core` (#9gq4f5u7): conflict-copy naming and parsing live in core so
 * the server and the sync engine share one implementation.
 */
export {
  CONFLICT_DEVICE_MAX,
  CONFLICT_NAME_MAX,
  cleanConflictDevice,
  conflictCopyName,
  gumplyConflictCopyOf,
  type GumplyConflictCopyName,
} from "@gumply/core";
