/**
 * The user guide on GitHub (#6ka8s7mf): `docs/guide/<en|ru>/README.md`, by
 * the app's language. Cmd+K → "Open the user guide" (#snuin2ja) opens it; the
 * desktop's Help → User Guide uses the same URL (apps/desktop/src/urls.ts,
 * kept equal by a unit test).
 */
export const USER_GUIDE_BASE = "https://github.com/arslanarm/gumply/blob/main/docs/guide";

export function userGuideUrl(language: string): string {
  const folder = language === "ru" ? "ru" : "en";
  return `${USER_GUIDE_BASE}/${folder}/README.md`;
}

/** Anchor slugs GitHub generates for the keychain section heading. */
const KEYCHAIN_ANCHOR: Record<"en" | "ru", string> = {
  en: "gumply-sync-and-your-keychain",
  ru: "gumply-sync-и-связка-ключей",
};

/** L2 "Learn more": the getting-started page's keychain section, by language. */
export function syncKeychainGuideUrl(language: string): string {
  const folder = language === "ru" ? "ru" : "en";
  return `${USER_GUIDE_BASE}/${folder}/getting-started.md#${KEYCHAIN_ANCHOR[folder]}`;
}
