import { describe, expect, it } from "vitest";
import { linuxPasswordStoreSwitch } from "../../src/sync/password-store.js";

describe("L2 Linux password store", () => {
  it("asks for gnome-libsecret on a non-KDE Linux desktop", () => {
    expect(linuxPasswordStoreSwitch({ platform: "linux", env: { XDG_CURRENT_DESKTOP: "sway" } })).toBe("gnome-libsecret");
    expect(linuxPasswordStoreSwitch({ platform: "linux", env: { XDG_CURRENT_DESKTOP: "Hyprland" } })).toBe("gnome-libsecret");
    expect(linuxPasswordStoreSwitch({ platform: "linux", env: {} })).toBe("gnome-libsecret");
  });

  it("leaves KDE on Chromium's kwallet default", () => {
    expect(linuxPasswordStoreSwitch({ platform: "linux", env: { XDG_CURRENT_DESKTOP: "KDE" } })).toBeNull();
    expect(linuxPasswordStoreSwitch({ platform: "linux", env: { XDG_CURRENT_DESKTOP: "plasma" } })).toBeNull();
  });

  it("never overrides an explicit --password-store flag", () => {
    expect(linuxPasswordStoreSwitch({ platform: "linux", env: {}, argv: ["--password-store=basic"] })).toBeNull();
    expect(linuxPasswordStoreSwitch({ platform: "linux", env: {}, argv: ["--password-store", "kwallet6"] })).toBeNull();
  });

  it("does not fight the dev basic_text escape hatch", () => {
    expect(linuxPasswordStoreSwitch({ platform: "linux", env: { GUMPLY_SYNC_PASSWORD_STORE: "basic" } })).toBeNull();
  });

  it("does nothing outside Linux", () => {
    expect(linuxPasswordStoreSwitch({ platform: "darwin", env: { XDG_CURRENT_DESKTOP: "sway" } })).toBeNull();
    expect(linuxPasswordStoreSwitch({ platform: "win32", env: {} })).toBeNull();
  });
});
