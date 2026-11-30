// Invented fixture notes: the shape `scripts/seed-big.mjs` makes, but written
// straight into the in-memory vault (no real vault, no network).

import { ROOT } from "./memfs.js";

const TAGS = ["seed", "demo", "research", "journal", "reading"];

export function fixtureFiles(count: number): Array<{ path: string; text: string }> {
  const entries: Array<{ path: string; text: string }> = [];
  entries.push({
    path: `${ROOT}/Big Vault.md`,
    text: ["# Big Vault", "", `A generated vault of ${count} pages, for the mobile spike.`, "", "#seed"].join("\n"),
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
