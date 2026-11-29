import { describe, expect, it } from "vitest";
import { alternateLayoutQuery, mapKeyboardLayout } from "../src/lib/keyboard-layout.js";

describe("mapKeyboardLayout", () => {
  it("maps a Russian query to the intended Latin one", () => {
    expect(mapKeyboardLayout("ыщгз")).toBe("soup");
    expect(mapKeyboardLayout("сфау")).toBe("cafe");
    expect(mapKeyboardLayout("ghbdtn")).toBe("привет");
  });

  it("maps a Latin query to Russian too", () => {
    expect(mapKeyboardLayout("Ghbdtn")).toBe("Привет");
    expect(mapKeyboardLayout("ghbdtn dtyf")).toBe("привет вена");
  });

  it("picks one direction for the whole query, not per character", () => {
    expect(mapKeyboardLayout("кусшзуы.ыщгз")).toBe("recipes/soup");
    expect(mapKeyboardLayout("привет,")).toBe("ghbdtn?");
  });

  it("maps the punctuation keys, unshifted and shifted", () => {
    expect(mapKeyboardLayout(";',./[]")).toBe("жэбю.хъ");
    expect(mapKeyboardLayout("жэбю")).toBe(";',.");
    expect(mapKeyboardLayout("хъ")).toBe("[]");
    expect(mapKeyboardLayout(':"{}<>')).toBe("ЖЭХЪБЮ");
    expect(mapKeyboardLayout("ЖЭХЪБЮ")).toBe(':"{}<>');
    expect(mapKeyboardLayout("?")).toBe(",");
    expect(mapKeyboardLayout("а,")).toBe("f?");
    expect(mapKeyboardLayout("#")).toBe("№");
    expect(mapKeyboardLayout("а№")).toBe("f#");
    expect(mapKeyboardLayout("`")).toBe("ё");
    expect(mapKeyboardLayout("ё")).toBe("`");
    expect(mapKeyboardLayout("~")).toBe("Ё");
    expect(mapKeyboardLayout("Ё")).toBe("~");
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

  it("never remaps #tags, №, > commands, short words or blank queries", () => {
    expect(alternateLayoutQuery("#ыщгз", false)).toBeNull();
    expect(alternateLayoutQuery("№ыщгз", false)).toBeNull();
    expect(alternateLayoutQuery("> ыщгз", false)).toBeNull();
    expect(alternateLayoutQuery("да", false)).toBeNull();
    expect(alternateLayoutQuery("   ", false)).toBeNull();
  });

  it("does nothing when the other layout gives the same text", () => {
    expect(alternateLayoutQuery("123", false)).toBeNull();
  });
});
