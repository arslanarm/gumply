/** Removing a device stops every vault on it, so it asks first, in the desktop and the browser app. */
import { useT } from "../i18n/index.js";
import { ConfirmDialog } from "./ConfirmDialog.js";

export function RemoveDeviceDialog({ name, onCancel, onConfirm }: { name: string; onCancel: () => void; onConfirm: () => void }) {
  const t = useT();
  return (
    <ConfirmDialog
      heading={t("settings.sync.devices.removeTitle", { name })}
      body={t("settings.sync.devices.removeText", { name })}
      confirmLabel={t("settings.sync.devices.removeConfirm")}
      testId="sync-revoke-confirm"
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}
