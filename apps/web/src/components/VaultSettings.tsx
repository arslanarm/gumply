/**
 * "This vault: <name>" (plan/sync-ux): everything that affects only the open vault. What affects the
 * account and other vaults is in Account (SyncDialog).
 */
import { useEffect, useId, useRef, useState } from "react";
import type { SyncState } from "../lib/sync-bridge.js";
import { useT } from "../i18n/index.js";
import { useModal } from "../lib/modal.js";
import { useEscape } from "../lib/use-escape.js";
import { useOpenVault } from "../lib/use-open-vault.js";
import { Icon } from "./Icon.js";
import { SyncPeople } from "./SyncPeople.js";
import { SyncVaultPane, type VaultDetails } from "./SyncVaultPane.js";

type Tab = "sync" | "people";
const TABS: readonly Tab[] = ["sync", "people"];

export function VaultSettings({ state, onClose, ...details }: VaultDetails & { state: SyncState; onClose: () => void }) {
  const t = useT();
  const id = useId();
  const modalRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  useModal(modalRef);
  // While "Stop syncing?" is open, Escape answers that question only.
  useEscape(() => {
    if (!document.querySelector('[data-testid="sync-turn-off-confirm"]')) onClose();
  });
  useEffect(() => {
    closeRef.current?.focus();
  }, []);
  const [tab, setTab] = useState<Tab>("sync");
  const open = useOpenVault(state);
  const { name } = details;
  const shared = state.phase === "ready" && open.boundVaultId && !open.openingShared && !open.noAccess ? open.boundVaultId : null;

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="modal mcp-dialog sync-dialog" role="dialog" ref={modalRef} aria-modal="true" aria-labelledby={`${id}-title`} data-testid="vault-settings">
        <div className="mcp-dialog-head">
          <h2 id={`${id}-title`}>{t("settings.sync.vaultSettings.title", { name })}</h2>
          <button type="button" className="icon-button" aria-label={t("common.close")} onClick={onClose} ref={closeRef}>
            <Icon name="x" size={16} />
          </button>
        </div>
        <p className="mcp-note">{t("settings.sync.vaultSettings.scope", { name })}</p>
        <div
          className="sync-tabs"
          role="tablist"
          aria-labelledby={`${id}-title`}
          onKeyDown={(event) => {
            if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
            event.preventDefault();
            const next = TABS[(TABS.indexOf(tab) + 1) % TABS.length]!;
            setTab(next);
            document.getElementById(`${id}-${next}`)?.focus();
          }}
        >
          {TABS.map((item) => (
            <button
              key={item}
              type="button"
              role="tab"
              id={`${id}-${item}`}
              aria-selected={tab === item}
              aria-controls={`${id}-panel`}
              tabIndex={tab === item ? 0 : -1}
              data-testid={`vault-settings-tab-${item}`}
              onClick={() => setTab(item)}
            >
              {t(item === "sync" ? "settings.sync.vaultSettings.tabSync" : "settings.sync.vaultSettings.tabPeople")}
            </button>
          ))}
        </div>
        <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${tab}`}>
          {tab === "sync" ? (
            <SyncVaultPane state={state} open={open} details={details} onTurnedOff={onClose} />
          ) : shared ? (
            <SyncPeople vaultId={shared} accountId={state.accountId} name={name} />
          ) : (
            <p className="mcp-note" data-testid="vault-settings-no-people">
              {t(open.noAccess ? "settings.sync.removed.banner" : state.phase === "renew" ? "settings.sync.renew" : state.phase === "unreachable" ? "settings.sync.unreachable" : open.openingShared ? "settings.sync.share.opening" : "settings.sync.vaultSettings.peopleNotSynced", { name })}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
