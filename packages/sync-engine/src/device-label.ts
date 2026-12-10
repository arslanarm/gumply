/**
 * A1 (#xwzvvn9b): how History and notes name a device. Another person's device reads
 * "<device> (<person>)"; one's own devices, and an author whose person isn't known, keep the
 * plain device name. Shared by the engine's rounds and the desktop's live sessions (#8f59xcxa).
 */
export function formatDevice(
  account: string,
  deviceName: string,
  ownAccount: string,
  personNameFor?: (account: string) => string | undefined,
): string {
  const person = personNameFor?.(account);
  return person && account !== ownAccount ? `${deviceName} (${person})` : deviceName;
}
