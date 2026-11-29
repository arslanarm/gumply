import { describe, expect, it } from "vitest";
import { alternateLayoutQuery, mapKeyboardLayout } from "../src/lib/keyboard-layout.js";

describe("mapKeyboardLayout", () => {
  it("maps a query typed on the Russian layout to the intended Latin one", () => {
    expect(mapKeyboardLayout("ыщгз")).toBe("soup");
    expect(mapKeyboardLayout("сфау")).toBe("cafe");
    expect(mapKeyboardLayout("ghbdtn")).toBe("привет");
  });

  it("maps back from Latin to Russian too", () => {
    expect(mapKeyboardLayout("Ghbdtn")).toBe("Привет");
    expect(mapKeyboardLayout("ghbdtn dtyf")).toBe("привет вена");
  });

  it("maps the punctuation keys both ways", () => {
    expect(mapKeyboardLayout(";',./[]")).toBe("жэбю.хъ");
    expect(mapKeyboardLayout("жэбю")).toBe(";',.");
    expect(mapKeyboardLayout("хъ")).toBe("[]");
    expect(mapKeyboardLayout("`")).toBe("ё");
    expect(mapKeyboardLayout("ё")).toBe("`");
  });

  it("keeps spaces, digits and unknown characters", () => {
    expect(mapKeyboardLayout("12 34")).toBe("12 34");
    expect(mapKeyboardLayout("ыщгз!")).toBe("soup!");
  });
});

describe("alternateLayoutQuery", () => {
  it("is only offered when the query as typed found nothing", () => {
    expect(alternateLayoutQuery("ыщгз", true)).toBeNull();
    expect(alternateLayoutQuery("ыщгз", false)).toBe("soup");
    expect(alternateLayoutQuery("ghbdtn", false)).toBe("привет");
  });

  it("never remaps #tags, > commands or blank queries", () => {
    expect(alternateLayoutQuery("#ыщгз", false)).toBeNull();
    expect(alternateLayoutQuery("> ыщгз", false)).toBeNull();
    expect(alternateLayoutQuery("   ", false)).toBeNull();
  });

  it("does nothing when the other layout gives the same text", () => {
    expect(alternateLayoutQuery("123", false)).toBeNull();
  });
});
