/**
 * Browser mode only (plan/web-app §2/§8 B3): list, switch, create, rename and
 * delete browser vaults. The desktop app keeps its own vault rail; this renders
 * nothing outside the browser build.
 *
 * Switching, creating and deleting the active vault flush pending saves first:
 * in the browser the exit `beforeunload` save is a request to a Worker that
 * dies with the page, so it cannot be relied on.
 */
import { useEffect, useState } from "react";
import { useT } from "../i18n/index.js";
import { workerCommand, workerTransportEnabled } from "../api/worker-transport.js";
import { flushAllSaves } from "../lib/pending-saves.js";
import { deleteVaultStorage } from "../lib/opfs-vault-sink.js";
import {
  activeVaultId,
  createVault,
  DEFAULT_VAULT_ID,
  forgetVault,
  listVaults,
  renameVault,
  sendVaultName,
  setActiveVault,
  switcherVaults,
  type BrowserVault,
} from "../lib/vaults.js";
import { Icon } from "./Icon.js";

export function VaultSwitcher() {
  const t = useT();
  const browser = workerTransportEnabled();
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<BrowserVault[]>(() => listVaults());
  const [active, setActive] = useState(() => activeVaultId());
  const [newName, setNewName] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (browser) void sendVaultName(workerCommand);
  }, [browser]);

  if (!browser) return null;
  const vaults = switcherVaults(list, active, t("vaultSwitcher.defaultVault"));
  const activeName = vaults.find((vault) => vault.active)?.name ?? active;

  const refresh = () => {
    setList(listVaults());
    setActive(activeVaultId());
  };
  const reloadIfSaved = async (): Promise<boolean> => {
    if (await flushAllSaves()) return true;
    setNotice(t("vaultSwitcher.saveFirst"));
    return false;
  };
  const switchTo = async (id: string) => {
    if (id === active) return; // already here
    if (!(await reloadIfSaved())) return;
    setActiveVault(id);
    window.location.reload();
  };
  const create = async () => {
    if (!(await reloadIfSaved())) return;
    const name = newName.trim() || t("vaultSwitcher.newDefault");
    const vault = createVault(name);
    setActiveVault(vault.id);
    window.location.reload();
  };
  const saveRename = () => {
    if (editingId) {
      renameVault(editingId, editName);
      void sendVaultName(workerCommand);
    }
    setEditingId(null);
    refresh();
  };
  const remove = async (id: string) => {
    const wasActive = id === active;
    if (wasActive && !(await reloadIfSaved())) return;
    try {
      if (wasActive) {
        // Leave the vault before removing it under the running Worker.
        setActiveVault(DEFAULT_VAULT_ID);
      }
      await deleteVaultStorage(id);
      forgetVault(id);
    } catch (error) {
      console.error("[gumply] deleting the vault failed:", error);
      if (wasActive) {
        setActiveVault(id); // put the active id back: nothing was deleted
        setActive(id);
      }
      setNotice(t("vaultSwitcher.deleteFailed"));
      return;
    }
    if (id === active) {
      window.location.reload();
      return;
    }
    setConfirmId(null);
    refresh();
  };

  return (
    <div className="vault-switcher">
      <button
        type="button"
        className="icon-button vault-switcher-button"
        data-testid="vault-switcher-button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t("vaultSwitcher.current", { name: activeName })}
        data-tooltip={t("vaultSwitcher.title")}
        onClick={() => {
          setList(listVaults());
          setActive(activeVaultId());
          setNotice(null);
          setOpen((value) => !value);
        }}
      >
        <Icon name="folder" size={16} />
      </button>
      {open ? (
        <div className="vault-switcher-popover" role="dialog" aria-label={t("vaultSwitcher.title")} data-testid="vault-switcher">
          <p className="settings-section-title">{t("vaultSwitcher.title")}</p>
          {notice ? (
            <p className="settings-hint" role="status" data-testid="vault-switcher-notice">
              {notice}
            </p>
          ) : null}
          <div className="vault-switcher-list">
            {vaults.map((vault) => (
              <div
                key={vault.id}
                className={`vault-switcher-row${vault.active ? " is-active" : ""}`}
                data-testid="vault-switcher-row"
                data-vault-id={vault.id}
              >
                {editingId === vault.id ? (
                  <span className="vault-switcher-edit">
                    <input
                      className="vault-switcher-input"
                      data-testid="vault-switcher-rename-input"
                      value={editName}
                      autoFocus
                      onChange={(event) => setEditName(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") saveRename();
                        if (event.key === "Escape") setEditingId(null);
                      }}
                    />
                    <button type="button" className="button-secondary" data-testid="vault-switcher-rename-save" onClick={saveRename}>
                      {t("vaultSwitcher.save")}
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="vault-switcher-name-button"
                    data-testid="vault-switcher-item"
                    data-vault-id={vault.id}
                    aria-current={vault.active ? "true" : undefined}
                    onClick={() => void switchTo(vault.id)}
                  >
                    {vault.name}
                  </button>
                )}
                <span className="vault-switcher-actions">
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={t("vaultSwitcher.rename")}
                    data-testid="vault-switcher-rename"
                    onClick={() => {
                      setEditingId(vault.id);
                      setEditName(vault.name);
                      setConfirmId(null);
                    }}
                  >
                    <Icon name="pencil" size={14} />
                  </button>
                  {vault.deletable ? (
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={t("vaultSwitcher.delete")}
                      data-testid="vault-switcher-delete"
                      onClick={() => {
                        setConfirmId(vault.id);
                        setEditingId(null);
                      }}
                    >
                      <Icon name="trash" size={14} />
                    </button>
                  ) : null}
                </span>
                {confirmId === vault.id ? (
                  <div className="vault-switcher-confirm" data-testid="vault-switcher-confirm">
                    <p>{t("vaultSwitcher.deleteConfirm")}</p>
                    <div className="vault-switcher-confirm-actions">
                      <button type="button" className="button-secondary" data-testid="vault-switcher-delete-cancel" onClick={() => setConfirmId(null)}>
                        {t("vaultSwitcher.cancel")}
                      </button>
                      <button type="button" className="button-primary" data-testid="vault-switcher-delete-confirm" onClick={() => void remove(vault.id)}>
                        {t("vaultSwitcher.deleteConfirmAction")}
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
          <div className="vault-switcher-create">
            <input
              className="vault-switcher-input"
              data-testid="vault-switcher-new-name"
              placeholder={t("vaultSwitcher.newName")}
              value={newName}
              onChange={(event) => setNewName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void create();
              }}
            />
            <button type="button" className="button-primary" data-testid="vault-switcher-create" onClick={() => void create()}>
              {t("vaultSwitcher.create")}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
