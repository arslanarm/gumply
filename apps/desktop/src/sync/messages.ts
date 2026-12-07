/** Device-link wording from spec/sync-device-link §4–§5, in en and ru. */
export const linkMessages = {
  en: {
    waiting: "Waiting for your other device…",
    newDeviceCode: (code: string) =>
      `Open Gumply on a device you already use and choose Settings → Devices → Approve a new device. Then type this code there: ${code}`,
    incomingRequest: (name: string, time: string) =>
      `A new device wants your keys: ${name}, requested at ${time}. Only continue if you are holding that device right now.`,
    approve: "Continue",
    reject: "This isn't me",
    typeCode: "Type the code shown on the new device.",
    mismatch:
      "The codes don't match. Nothing was shared. If you didn't just set up a new device, someone may be trying to get into your account: change your password.",
    mismatchNewDevice: "The codes don't match. Nothing was shared.",
    failed: "Linking failed. Nothing was shared. Try again, or use your recovery key.",
    linked: "Device added.",
  },
  ru: {
    waiting: "Ждём ваше другое устройство…",
    newDeviceCode: (code: string) =>
      `Откройте Gumply на устройстве, которым уже пользуетесь, и выберите Настройки → Устройства → Одобрить новое устройство. Затем введите там этот код: ${code}`,
    incomingRequest: (name: string, time: string) =>
      `Новое устройство хочет получить ваши ключи: ${name}, запрос в ${time}. Продолжайте, только если это устройство сейчас у вас в руках.`,
    approve: "Продолжить",
    reject: "Это не я",
    typeCode: "Введите код, показанный на новом устройстве.",
    mismatch:
      "Коды не совпадают. Ничего не передано. Если вы только что не настраивали новое устройство, возможно, кто-то пытается войти в ваш аккаунт: смените пароль.",
    mismatchNewDevice: "Коды не совпадают. Ничего не передано.",
    failed: "Связать не удалось. Ничего не передано. Попробуйте снова или используйте ключ восстановления.",
    linked: "Устройство добавлено.",
  },
} as const;

export type LinkLanguage = keyof typeof linkMessages;

/** `123456` → `123 456`, as both screens show it. */
export function formatLinkCode(code: string): string {
  const digits = code.replace(/\D/g, "");
  return digits.length === 6 ? `${digits.slice(0, 3)} ${digits.slice(3)}` : digits;
}

/** Compare what the person typed with the canonical six digits. */
export function codeMatches(typed: string, expected: string): boolean {
  return typed.replace(/\D/g, "") === expected.replace(/\D/g, "");
}
