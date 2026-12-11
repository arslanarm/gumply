/** The synced vault's name, the same on every device and for everyone in it (#qbasczih). */
import { useEffect, useState } from "react";
import { syncCommand } from "../lib/sync-bridge.js";
import { useT } from "../i18n/index.js";

const ERROR_KEY: Record<string, string> = {
  read_only: "settings.sync.vaultSettings.nameReadOnly",
  folder_replaced: "settings.sync.status.folderReplaced",
};

export function SyncVaultName({
  name,
  folder,
  readOnly,
  onRenamed,
}: {
  /** Missing when the vault has no name yet; its folder's is then only a hint. */
  name?: string;
  folder: string;
  readOnly: boolean;
  onRenamed: () => void;
}) {
  const t = useT();
  const [saved, setSaved] = useState(name ?? "");
  const [value, setValue] = useState(name ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A name from another device, or one that arrives after the dialog opened; never over an edit.
  useEffect(() => {
    const next = name ?? "";
    setValue((current) => (current === saved ? next : current));
    setSaved(next);
  }, [name]);

  const next = value.trim();
  const rename = async () => {
    if (!next || next === saved || busy) return;
    setBusy(true);
    setError(null);
    try {
      await syncCommand("sync.vault.rename", { name: next });
      setSaved(next);
      setValue(next);
      onRenamed();
    } catch (failure) {
      setError(t((ERROR_KEY[(failure as { code?: string }).code ?? ""] ?? "settings.sync.error") as never));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mcp-section">
      <form
        className="sync-field"
        data-testid="vault-settings-name"
        onSubmit={(event) => {
          event.preventDefault();
          void rename();
        }}
      >
        <label>
          <span>{t("settings.sync.vaultSettings.name")}</span>
          <input
            type="text"
            maxLength={200}
            data-testid="vault-settings-name-input"
            value={value}
            placeholder={folder}
            disabled={readOnly}
            onChange={(event) => setValue(event.target.value)}
          />
        </label>
        {next && next !== saved ? (
          <button type="submit" className="button-secondary" data-testid="vault-settings-rename" disabled={busy}>
            {t("settings.sync.vaultSettings.rename")}
          </button>
        ) : null}
      </form>
      <p className="mcp-note">{t(readOnly ? "settings.sync.vaultSettings.nameReadOnly" : "settings.sync.vaultSettings.nameHint")}</p>
      {error ? <p className="mcp-error" role="alert" data-testid="vault-settings-name-error">{error}</p> : null}
    </section>
  );
}
