// Invented fixture notes: the shape `scripts/seed-big.mjs` makes, but written
// straight into the in-memory vault (no real vault, no network). Shared by the
// Worker fixtures and the B1 acceptance/parity tests.

import { ROOT } from "./paths.js";

const TAGS = ["seed", "demo", "research", "journal", "reading"];

export function fixtureFiles(count: number): Array<{ path: string; text: string }> {
  const entries: Array<{ path: string; text: string }> = [];
  entries.push({
    path: `${ROOT}/Big Vault.md`,
    text: ["# Big Vault", "", `A generated vault of ${count} pages, for browser-engine tests.`, "", "#seed"].join("\n"),
  });
  for (let index = 1; index <= count; index += 1) {
    const next = (index % count) + 1;
    const later = ((index + 7) % count) + 1;
    const links = [`[[Page ${next}]]`, `[[Page ${later}]]`];
    if (index % 13 === 0) links.push(`[[Missing topic ${index}]]`);
    const tag = TAGS[index % TAGS.length];
    const text = [
      `# Page ${index}`,
      "",
      `Seeded page ${index} of ${count}.`,
      "",
      `Related: ${links.join(" ")}`,
      "",
      `#${tag} #seed`,
      "",
    ].join("\n");
    entries.push({ path: `${ROOT}/Page ${index}.md`, text });
  }
  return entries;
}

export type FixtureKind = "small" | "realistic" | "media" | "large" | "csp";

/** Deterministic PRNG (mulberry32), so the B2 vault is the same every run. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = (
  "vault note index link graph search editor board canvas project idea plan review budget travel recipe garden " +
  "meeting summary draft chapter research source method result question answer example detail history future " +
  "morning evening winter summer river mountain city office kitchen garden library music sketch colour light " +
  "measure pattern signal bridge window garden harbour market letter number wisdom quiet careful steady"
).split(" ");

function sentence(rng: () => number): string {
  const words: string[] = [];
  const length = 8 + Math.floor(rng() * 14);
  for (let index = 0; index < length; index += 1) words.push(WORDS[Math.floor(rng() * WORDS.length)]!);
  const text = words.join(" ");
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

function prose(rng: () => number, size: number): string {
  const paragraphs: string[] = [];
  let length = 0;
  while (length < size) {
    const parts: string[] = [];
    for (let index = 0; index < 4; index += 1) parts.push(sentence(rng));
    const paragraph = parts.join(" ");
    paragraphs.push(paragraph);
    length += paragraph.length + 2;
  }
  return paragraphs.join("\n\n");
}

/**
 * B2's invented vault with a realistic size shape (the small fixture is
 * ~100-byte notes and cannot exercise the cost of holding a real 10k vault):
 * median ~2–3 KB of prose, ~5% at 20–50 KB, some lists/code/frontmatter, and
 * a few links per page. Deterministic.
 */
export function realisticFixtureFiles(count: number, seed = 20261209): Array<{ path: string; text: string }> {
  const rng = mulberry32(seed);
  const entries: Array<{ path: string; text: string }> = [
    { path: `${ROOT}/Big Vault.md`, text: ["# Big Vault", "", prose(rng, 400), "", "#seed"].join("\n") },
  ];
  for (let index = 1; index <= count; index += 1) {
    const roll = rng();
    const size = roll < 0.05 ? 20_000 + Math.floor(rng() * 30_000) : 1_200 + Math.floor(rng() * 2_800);
    const links = [`[[Page ${(index % count) + 1}]]`, `[[Page ${((index + 7) % count) + 1}]]`];
    if (index % 13 === 0) links.push(`[[Missing topic ${index}]]`);

    const parts: string[] = [];
    if (index % 4 === 0) parts.push("---", "tags: [seed, project]", `status: ${index % 2 ? "open" : "done"}`, "---", "");
    parts.push(`# Page ${index}`, "", prose(rng, size));
    if (index % 7 === 0) parts.push("", "- first point", "- second point", "- third point");
    if (index % 11 === 0) parts.push("", "```ts", "const value = compute(input);", "console.log(value);", "```");
    parts.push("", `Related: ${links.join(" ")}`, "", "#seed #project", "");
    entries.push({ path: `${ROOT}/Page ${index}.md`, text: parts.join("\n") });
  }
  return entries;
}


/**
 * B3: a tiny vault with an image attachment used both as a page cover and as
 * an inline image, plus a deeply nested page (OPFS temp names embed the
 * encoded path, so long paths must work).
 */
// `_count` keeps the generator signature uniform; media always makes one vault.
export function mediaFixtureFiles(_count = 1): Array<{ path: string; text: string }> {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="48"><rect width="64" height="48" fill="#4f46e5"/></svg>';
  return [
    {
      path: `${ROOT}/Gallery.md`,
      text: ["---", "cover: attachments/cover.svg", "---", "# Gallery", "", "![[attachments/cover.svg]]", ""].join("\n"),
    },
    { path: `${ROOT}/attachments/cover.svg`, text: svg },
    {
      // Percent-encodes to 379 characters: well past a 255-byte file-name
      // limit, so the temp name must not embed the path (Cyrillic -> 6 each).
      path: `${ROOT}/Проекты/2026/Клиенты/Документы/Итоги года по клиенту номер двадцать два.md`,
      text: "# Итоги года\n\nГлубоко вложенная страница.\n",
    },
  ];
}


/** B5-3: a moderately large invented vault (default 12 files x 5 MiB = 60 MB). */
export function largeFixtureFiles(count = 12, sizeBytes = 5 * 1024 * 1024): Array<{ path: string; text: string }> {
  const paragraph = "Large invented note for the export memory test. ".repeat(100);
  const files: Array<{ path: string; text: string }> = [];
  for (let index = 1; index <= count; index += 1) {
    let text = `# Large ${index}\n\n`;
    while (text.length < sizeBytes) text += paragraph + "\n\n";
    files.push({ path: `${ROOT}/Large ${index}.md`, text });
  }
  return files;
}


/** B7: pages that render KaTeX and Mermaid, to prove the CSP allows them. */
export function cspFixtureFiles(_count = 1): Array<{ path: string; text: string }> {
  return [
    {
      path: `${ROOT}/Math.md`,
      text: ["# Math", "", "Inline $E = mc^2$ and a display block:", "", "$$", "\\int_0^1 x\\,dx = \\frac{1}{2}", "$$", ""].join("\n"),
    },
    {
      path: `${ROOT}/Diagram.md`,
      text: ["# Diagram", "", "```mermaid", "graph TD;", "  A-->B;", "```", ""].join("\n"),
    },
  ];
}
