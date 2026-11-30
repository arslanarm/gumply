import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { COLOR_NAMES } from "../src/editor/color.js";

/*
 * #dssv5666 (should 3): a chosen Link colour covers every uncoloured link, so each palette option
 * is readable running text: at least WCAG AA 4.5:1 on the page background in both themes. The
 * values live in styles.css (link use only); this test reads them and computes the ratio.
 */
const css = readFileSync(fileURLToPath(new URL("../src/styles.css", import.meta.url)), "utf8");

/** The body of the first block whose selector is exactly `selector`. */
function block(selector: string): string {
  const at = css.indexOf(`${selector} {`);
  expect(at, `missing ${selector}`).toBeGreaterThanOrEqual(0);
  const open = css.indexOf("{", at);
  const close = css.indexOf("}", open);
  return css.slice(open + 1, close);
}

function lastValue(selector: string, property: string): string {
  const matches = [...block(selector).matchAll(new RegExp(`${property}:\\s*([^;]+);`, "g"))];
  return (matches.at(-1)?.[1] ?? "").trim();
}

type Rgb = [number, number, number];

function rgb(value: string): Rgb {
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex) {
    const n = parseInt(hex[1]!, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const parts = /rgb\(\s*(\d+),\s*(\d+),\s*(\d+)\s*\)/.exec(value);
  if (!parts) throw new Error(`not a colour: ${value}`);
  return [Number(parts[1]), Number(parts[2]), Number(parts[3])];
}

const luminance = ([r, g, b]: Rgb): number => {
  const channel = (value: number) => {
    const v = value / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
};

function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

const LIGHT: [string, string] = ["light", ":root"];
const DARK: [string, string] = ["dark", ':root[data-theme="dark"]'];

describe("link colours are readable running text (#dssv5666)", () => {
  it.each([LIGHT, DARK])("every palette option reaches 4.5:1 on the page in %s", (theme, rootSelector) => {
    const selector = theme === "light" ? (name: string) => `:root[data-link-color="${name}"]` : (name: string) => `:root[data-theme="dark"][data-link-color="${name}"]`;
    // The stricter of the surfaces links sit on: --panel is #fff light, #242424 dark.
    const page = rgb(lastValue(rootSelector, "--panel"));
    for (const name of COLOR_NAMES) {
      const colour = rgb(lastValue(selector(name), "--link-color"));
      expect(contrast(colour, page), `${theme} ${name}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each([LIGHT, DARK])("the default accent link colour reaches 4.5:1 in %s", (_theme, rootSelector) => {
    const page = rgb(lastValue(rootSelector, "--panel"));
    const accent = rgb(lastValue(rootSelector, "--accent"));
    expect(contrast(accent, page)).toBeGreaterThanOrEqual(4.5);
  });

  it("web links keep the text colour until a Link colour is chosen (should 2)", () => {
    expect(lastValue(":root", "--web-link-color")).toBe("inherit");
    expect(lastValue(":root[data-link-color]", "--web-link-color")).toBe("var(--link-color)");
  });
});
