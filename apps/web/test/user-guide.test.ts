import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { USER_GUIDE_BASE, syncKeychainGuideUrl, userGuideUrl } from "../src/lib/user-guide.js";

/** #snuin2ja: Cmd+K → Open the user guide, by the app's language (the guide is #6ka8s7mf). */
describe("user guide URL", () => {
  it("ru opens the Russian guide; any other language the English one", () => {
    expect(userGuideUrl("en")).toBe("https://github.com/arslanarm/gumply/blob/main/docs/guide/en/README.md");
    expect(userGuideUrl("ru")).toBe("https://github.com/arslanarm/gumply/blob/main/docs/guide/ru/README.md");
    expect(userGuideUrl("de")).toBe("https://github.com/arslanarm/gumply/blob/main/docs/guide/en/README.md");
  });

  it("L2's Learn more points at the getting-started keychain heading, not the README", () => {
    expect(syncKeychainGuideUrl("en")).toBe(
      "https://github.com/arslanarm/gumply/blob/main/docs/guide/en/getting-started.md#gumply-sync-and-your-keychain",
    );
    expect(syncKeychainGuideUrl("ru")).toBe(
      "https://github.com/arslanarm/gumply/blob/main/docs/guide/ru/getting-started.md#gumply-sync-и-связка-ключей",
    );
    expect(syncKeychainGuideUrl("de")).toBe(syncKeychainGuideUrl("en"));
  });

  it("is the same URL as the desktop's Help → User Guide, once that has one", () => {
    const desktop = new URL("../../desktop/src/urls.ts", import.meta.url);
    const source = existsSync(desktop) ? readFileSync(desktop, "utf8") : "";
    const base = /USER_GUIDE_BASE\s*=\s*"([^"]+)"/.exec(source)?.[1];
    if (base !== undefined) expect(base).toBe(USER_GUIDE_BASE);
  });
});
