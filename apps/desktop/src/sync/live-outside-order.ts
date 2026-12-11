/**
 * The order main must use for a mapped outside frontmatter write: let the renderer's pending
 * autosave land first, then write/rescan, then publish the page's new version to the editor.
 */
export async function applyOutsideFrontmatterOrdered(deps: {
  flush(): Promise<void>;
  apply(): Promise<boolean>;
  publish(): void;
}): Promise<boolean> {
  await deps.flush();
  const applied = await deps.apply();
  if (applied) deps.publish();
  return applied;
}
