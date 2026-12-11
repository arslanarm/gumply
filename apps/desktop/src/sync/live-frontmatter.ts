/**
 * L-E3b Should 1: an outside frontmatter-only change maps; main writes the merged frontmatter
 * into the page file, keeping the file's body, so the next autosave/commit carries it.
 */
import { readFile, writeFile } from "node:fs/promises";
import { parseFrontmatter, serializeFrontmatter, type Frontmatter } from "@gumply/core";

export async function writeMergedFrontmatter(filePath: string, frontmatter: Frontmatter): Promise<void> {
  const text = await readFile(filePath, "utf8");
  const parsed = parseFrontmatter(text);
  const body = parsed.content.replace(/^\n+/, "");
  const next = `${serializeFrontmatter(frontmatter)}\n\n${body}`;
  await writeFile(filePath, next, "utf8");
}

/**
 * Main's outside-map follow-up: a mapped result that carries `frontmatter` writes it to the
 * page file. Returns true when it wrote (so the caller skips the copy/diverged path).
 */
export async function applyMappedFrontmatter(
  filePath: string,
  result: { mapped: boolean; frontmatter?: unknown } | null | undefined,
): Promise<boolean> {
  if (!result?.mapped || result.frontmatter === undefined) return false;
  await writeMergedFrontmatter(filePath, result.frontmatter as Frontmatter);
  return true;
}
