/** The Members row text: the account label, an optional pending marker, then the role. */
export function memberRowText(label: string, pendingLabel: string | null, roleLabel: string): string {
  return `${label}${pendingLabel ? ` · ${pendingLabel}` : ""} · ${roleLabel}`;
}
