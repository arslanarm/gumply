import { describe, expect, it } from "vitest";
import { backgroundClass, backgroundWash, PAGE_WASH_ALPHA } from "../src/lib/page-background";

/** #6vgk9krn: the page-background wash, and the contrast it must keep. */
describe("page background wash", () => {
  it("draws presets with palette variables at the one washed alpha", () => {
    expect(backgroundWash({ kind: "preset", name: "ocean" })).toBe(
      "linear-gradient(120deg, rgba(var(--color-blue-rgb), 0.12), rgba(var(--color-cyan-rgb), 0.12))",
    );
    expect(backgroundWash({ kind: "preset", name: "meadow" })).toContain("var(--color-green-rgb)");
    expect(PAGE_WASH_ALPHA).toBe(0.12);
  });

  it("draws a custom gradient at its angle with rgba stops", () => {
    expect(backgroundWash({ kind: "custom", angle: 135, stops: ["#112233", "#445566"] })).toBe(
      "linear-gradient(135deg, rgba(17, 34, 51, 0.12), rgba(68, 85, 102, 0.12))",
    );
    expect(backgroundWash({ kind: "custom", angle: 0, stops: ["#aabbcc", "#ddeeff", "#123456"] })).toBe(
      "linear-gradient(0deg, rgba(170, 187, 204, 0.12), rgba(221, 238, 255, 0.12), rgba(18, 52, 86, 0.12))",
    );
    expect(backgroundWash({ kind: "color", name: "green" })).toBeUndefined();
  });

  it("chooses the tint class for colours and the wash class for gradients", () => {
    expect(backgroundClass(null)).toBe("");
    expect(backgroundClass({ kind: "color", name: "green" })).toBe(" has-page-tint");
    expect(backgroundClass({ kind: "preset", name: "dusk" })).toBe(" has-page-wash");
    expect(backgroundClass({ kind: "custom", angle: 90, stops: ["#112233", "#445566"] })).toBe(" has-page-wash");
  });
});

/* The palette values from styles.css (light and dark). Keep in step with it. */
const LIGHT = {
  surface: [255, 255, 255],
  text: [38, 37, 31],
  muted: [101, 99, 92],
  links: [
    [82, 80, 74], [175, 45, 59], [177, 93, 9], [131, 105, 16], [20, 126, 59],
    [15, 129, 125], [17, 87, 164], [95, 69, 176], [161, 51, 102],
  ],
} as const;
const DARK = {
  surface: [25, 25, 25],
  text: [236, 236, 236],
  muted: [163, 163, 155],
  links: [
    [163, 163, 155], [251, 72, 78], [233, 151, 63], [224, 222, 113], [68, 207, 110],
    [83, 223, 221], [37, 139, 252], [168, 130, 255], [250, 153, 205],
  ],
} as const;

type Rgb = readonly [number, number, number];

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((value) => {
    const channel = value / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Rgb, b: Rgb): number {
  const first = luminance(a);
  const second = luminance(b);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

function over(fg: Rgb, bg: Rgb, alpha: number): Rgb {
  return fg.map((value, index) => Math.round(alpha * value + (1 - alpha) * bg[index]!)) as unknown as Rgb;
}

function mix(a: Rgb, b: Rgb, ratio: number): Rgb {
  return a.map((value, index) => Math.round(ratio * b[index]! + (1 - ratio) * value)) as unknown as Rgb;
}

describe("page background contrast (WCAG AA)", () => {
  it("keeps text, muted text and adjusted links >= 4.5:1 on the worst allowed wash", () => {
    // Any stop is between black and white, so those bound the composite in each theme.
    const lightSurface = over([0, 0, 0], LIGHT.surface as unknown as Rgb, PAGE_WASH_ALPHA);
    const darkSurface = over([255, 255, 255], DARK.surface as unknown as Rgb, PAGE_WASH_ALPHA);
    expect(contrast(LIGHT.text as unknown as Rgb, lightSurface)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(LIGHT.muted as unknown as Rgb, lightSurface)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(DARK.text as unknown as Rgb, darkSurface)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(DARK.muted as unknown as Rgb, darkSurface)).toBeGreaterThanOrEqual(4.5);

    // styles.css mixes a link colour 70% with --text on a washed page; all of them must stay AA.
    for (const link of LIGHT.links) {
      expect(contrast(mix(link as unknown as Rgb, LIGHT.text as unknown as Rgb, 0.3), lightSurface)).toBeGreaterThanOrEqual(4.5);
    }
    for (const link of DARK.links) {
      expect(contrast(mix(link as unknown as Rgb, DARK.text as unknown as Rgb, 0.3), darkSurface)).toBeGreaterThanOrEqual(4.5);
    }
  });
});
