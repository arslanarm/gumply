/** The desktop vault rail (#5iyfksze): one click between known vaults. */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../i18n/index.js";
import { clearVaultSettingsRequest, requestVaultSettings } from "../lib/vault-settings-request.js";
import { placeMenu, type MenuPlacement } from "../lib/menu-placement.js";
import {
  currentRailVault,
  settleOpening,
  vaultRailBridge,
  vaultRailCommand,
  vaultRailInitial,
  type VaultRailEntry,
  type VaultRailStatus,
} from "../lib/vault-rail.js";

/** The gap between the rail and a menu that opens beside it. */
const RAIL_GAP = 4;

/** #u2cjtuku: how soon a generic "Opening…" re-checks whether its switch already ended. */
const OPENING_RECHECK_MS = 1_500;

const ERROR_KEY: Record<string, string> = {
  unknown_vault: "vaultRail.errors.unknownVault",
  refused: "vaultRail.errors.refused",
  bad_command: "vaultRail.errors.badCommand",
  vault_rail_unavailable: "vaultRail.errors.unavailable",
  failed: "vaultRail.errors.failed",
};

const STATUS_KEY: Record<VaultRailStatus, string> = {
  synced: "vaultRail.status.synced",
  syncing: "vaultRail.status.syncing",
  attention: "vaultRail.status.attention",
  off: "vaultRail.status.off",
};

export function VaultRail({ onClose, onSettings }: { onClose: () => void; /** Show the open vault's settings; none when there is no sync. */ onSettings?: () => void }) {
  const t = useT();
  const [vaults, setVaults] = useState<VaultRailEntry[] | null>(null);
  const [active, setActive] = useState(0);
  const [addOpen, setAddOpen] = useState(false);
  const [menu, setMenu] = useState<{ path: string; x: number; y: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  // #dw2damj8: the vault being opened; "" is a generic switch started elsewhere.
  const [switching, setSwitching] = useState<string | null>(null);
  const switchingRef = useRef<string | null>(null);
  // The vault shown when the generic "Opening…" began: if it is still current, the switch was abandoned.
  const beforeSwitch = useRef<string | null>(null);
  const recheckTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragged = useRef<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const railRef = useRef<HTMLElement | null>(null);
  const addButtonRef = useRef<HTMLButtonElement | null>(null);
  const addMenuRef = useRef<HTMLDivElement | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const [addPlacement, setAddPlacement] = useState<MenuPlacement | null>(null);
  const [contextPlacement, setContextPlacement] = useState<MenuPlacement | null>(null);

  const updateSwitching = (value: string | null) => {
    switchingRef.current = value;
    setSwitching(value);
  };

  const clearRecheck = () => {
    if (recheckTimer.current !== null) {
      clearTimeout(recheckTimer.current);
      recheckTimer.current = null;
    }
  };

  /** A successful list means no switch is running: settle the generic marker. */
  const recheckOpening = () => {
    void vaultRailCommand("vault.list").then(
      (result) => {
        if (!Array.isArray(result?.vaults)) return;
        // A successful list means the switch ended: the old vault clears the marker,
        // a new one is about to reload the window.
        updateSwitching(settleOpening(switchingRef.current, beforeSwitch.current, result.vaults));
      },
      (failure) => {
        // Still switching: ask again shortly. Any other error leaves the marker until the page changes.
        if ((failure as { code?: unknown }).code === "switching") scheduleRecheck();
      },
    );
  };

  function scheduleRecheck(): void {
    clearRecheck();
    recheckTimer.current = setTimeout(() => {
      recheckTimer.current = null;
      recheckOpening();
    }, OPENING_RECHECK_MS);
  }

  const beginGenericOpening = () => {
    beforeSwitch.current = currentRailVault(vaults ?? []);
    updateSwitching("");
    scheduleRecheck();
  };

  /** A pushed rail update while a switch runs: clear "Opening…" once the old vault is current again. */
  const settleFromUpdate = (updated: VaultRailEntry[]) => {
    const next = settleOpening(switchingRef.current, beforeSwitch.current, updated);
    if (next === switchingRef.current) return;
    updateSwitching(next);
    if (next === null) clearRecheck();
  };

  useEffect(() => () => clearRecheck(), []);

  useEffect(() => {
    let live = true;
    vaultRailCommand("vault.list").then(
      (result) => live && setVaults(result.vaults),
      () => live && setError(t("vaultRail.failed")),
    );
    const bridge = vaultRailBridge();
    const off = bridge?.onChanged((payload) => {
      if (!live || !Array.isArray(payload?.vaults)) return;
      setVaults(payload.vaults);
      settleFromUpdate(payload.vaults);
    });
    return () => {
      live = false;
      off?.();
    };
  }, [t]);

  useEffect(() => {
    if (!addOpen && !menu) return;
    const close = () => {
      setAddOpen(false);
      setMenu(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [addOpen, menu]);

  // #mpz44eu4: the rail's menus are fixed, so measure them and place them with
  // `placeMenu`: beside the rail instead of centred over it (which pushed the
  // add menu off the left edge), and clamped inside the window.
  useLayoutEffect(() => {
    if (!addOpen) {
      setAddPlacement(null);
      return;
    }
    const place = () => {
      const menu = addMenuRef.current;
      const button = addButtonRef.current;
      const rail = railRef.current;
      if (!menu || !button || !rail) return;
      menu.style.maxHeight = "";
      const size = { width: menu.offsetWidth, height: menu.scrollHeight };
      const railRect = rail.getBoundingClientRect();
      const buttonRect = button.getBoundingClientRect();
      setAddPlacement(
        placeMenu({ point: { x: railRect.right + RAIL_GAP, y: buttonRect.top } }, size, {
          width: window.innerWidth,
          height: window.innerHeight,
        }),
      );
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [addOpen]);

  useLayoutEffect(() => {
    if (!menu) {
      setContextPlacement(null);
      return;
    }
    const place = () => {
      const list = contextMenuRef.current;
      if (!list) return;
      list.style.maxHeight = "";
      const size = { width: list.offsetWidth, height: list.scrollHeight };
      setContextPlacement(
        placeMenu({ point: { x: menu.x, y: menu.y } }, size, {
          width: window.innerWidth,
          height: window.innerHeight,
        }),
      );
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [menu]);

  const run = async (action: Promise<unknown>) => {
    setError(null);
    try {
      await action;
    } catch (failure) {
      const code = (failure as { code?: unknown }).code;
      // A switch is already running (perhaps from the menu): show a generic
      // "Opening…" and stay disabled until the window comes back on the new vault.
      if (code === "switching") {
        beginGenericOpening();
        return;
      }
      const key = typeof code === "string" ? ERROR_KEY[code] : undefined;
      setError(t((key ?? "vaultRail.errors.failed") as never));
    }
  };

  const switchTo = (vault: VaultRailEntry, done?: () => void) => {
    if (vault.current || switching !== null) return;
    setError(null);
    updateSwitching(vault.path);
    // Keep a generic "Opening…" set by a "switching" answer; clear our own once done.
    void run(vaultRailCommand("vault.switch", { path: vault.path })).then(() => {
      if (switchingRef.current !== "") updateSwitching(null);
      done?.();
    });
  };

  // Settings show only the open vault's state, so another vault is opened first and shows them itself.
  const openSettings = (vault: VaultRailEntry) => {
    setMenu(null);
    if (vault.current) {
      onSettings?.();
      return;
    }
    if (switching !== null) return;
    requestVaultSettings(vault.path);
    switchTo(vault, clearVaultSettingsRequest);
  };

  const move = (from: string, to: string) => {
    if (!vaults || from === to) return;
    const order = vaults.map((vault) => vault.path);
    const fromAt = order.indexOf(from);
    const toAt = order.indexOf(to);
    if (fromAt < 0 || toAt < 0) return;
    order.splice(toAt, 0, order.splice(fromAt, 1)[0]!);
    setVaults(vaults.slice().sort((a, b) => order.indexOf(a.path) - order.indexOf(b.path)));
    void run(vaultRailCommand("vault.reorder", { paths: order }));
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!vaults?.length) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next = (active + step + vaults.length) % vaults.length;
      setActive(next);
      listRef.current?.querySelectorAll<HTMLElement>("[data-vault-index]")[next]?.focus();
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      const next = event.key === "Home" ? 0 : vaults.length - 1;
      setActive(next);
      listRef.current?.querySelectorAll<HTMLElement>("[data-vault-index]")[next]?.focus();
    }
  };

  return (
    <nav ref={railRef} className="vault-rail" data-testid="vault-rail" aria-label={t("vaultRail.label")} aria-busy={switching !== null}>
      <div ref={listRef} className="vault-rail-list" role="listbox" aria-label={t("vaultRail.label")} onKeyDown={onKeyDown}>
        {(vaults ?? []).map((vault, index) => (
          <button
              key={vault.path}
              type="button"
              role="option"
              aria-selected={vault.current}
              aria-label={`${vault.name} — ${t(STATUS_KEY[vault.status] as never)}`}
              data-vault-index={index}
              data-testid="vault-rail-item"
              data-vault-path={vault.path}
              className={`vault-rail-item${vault.current ? " is-current" : ""}`}
              tabIndex={index === active ? 0 : -1}
              title={vault.name}
              disabled={switching !== null}
              draggable={switching === null}
              onFocus={() => setActive(index)}
              onDragStart={() => {
                dragged.current = vault.path;
              }}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault();
                if (dragged.current) move(dragged.current, vault.path);
                dragged.current = null;
              }}
              onClick={() => switchTo(vault)}
              onContextMenu={(event) => {
                event.preventDefault();
                setMenu({ path: vault.path, x: event.clientX, y: event.clientY });
              }}
            >
              <span className="vault-rail-initial" aria-hidden="true">
                {vaultRailInitial(vault.name)}
              </span>
              <span className={`vault-rail-dot is-${vault.status}`} data-testid="vault-rail-status" title={t(STATUS_KEY[vault.status] as never)} />
            </button>
        ))}
      </div>
      <button
        ref={addButtonRef}
        type="button"
        className="vault-rail-add"
        data-testid="vault-rail-add"
        disabled={switching !== null}
        aria-label={t("vaultRail.add")}
        title={t("vaultRail.add")}
        onClick={(event) => {
          event.stopPropagation();
          setAddOpen((value) => !value);
        }}
      >
        +
      </button>
      {addOpen ? (
        <div
          ref={addMenuRef}
          className="vault-rail-menu"
          role="menu"
          data-testid="vault-rail-add-menu"
          style={
            addPlacement
              ? { left: addPlacement.left, top: addPlacement.top, maxHeight: addPlacement.maxHeight }
              : { left: 0, top: 0, visibility: "hidden" }
          }
          onPointerDown={(event) => event.stopPropagation()}
        >
          <button type="button" role="menuitem" data-testid="vault-rail-open-dialog" disabled={switching !== null} onClick={() => void run(vaultRailCommand("vault.openDialog"))}>
            {t("vaultRail.open")}
          </button>
          <button type="button" role="menuitem" data-testid="vault-rail-create-dialog" disabled={switching !== null} onClick={() => void run(vaultRailCommand("vault.createDialog"))}>
            {t("vaultRail.create")}
          </button>
        </div>
      ) : null}
      {menu ? (
        <div
          ref={contextMenuRef}
          className="vault-rail-menu"
          role="menu"
          data-testid="vault-rail-context-menu"
          style={
            contextPlacement
              ? { left: contextPlacement.left, top: contextPlacement.top, maxHeight: contextPlacement.maxHeight }
              : { left: 0, top: 0, visibility: "hidden" }
          }
          onPointerDown={(event) => event.stopPropagation()}
        >
          <button type="button" role="menuitem" data-testid="vault-rail-show-in-folder" disabled={switching !== null} onClick={() => void run(vaultRailCommand("vault.showInFolder", { path: menu.path }))}>
            {t("vaultRail.showInFolder")}
          </button>
          {onSettings ? (
            <button
              type="button"
              role="menuitem"
              data-testid="vault-rail-settings"
              disabled={switching !== null}
              onClick={() => {
                const vault = vaults?.find((item) => item.path === menu.path);
                if (vault) openSettings(vault);
              }}
            >
              {t("vaultRail.settings")}
            </button>
          ) : null}
          <button
            type="button"
            role="menuitem"
            data-testid="vault-rail-remove"
            disabled={switching !== null || vaults?.find((vault) => vault.path === menu.path)?.current === true}
            onClick={() => void run(vaultRailCommand("vault.remove", { path: menu.path }))}
          >
            {t("vaultRail.remove")}
          </button>
        </div>
      ) : null}
      <button type="button" className="vault-rail-hide" data-testid="vault-rail-hide" aria-label={t("vaultRail.hide")} title={t("vaultRail.hide")} onClick={onClose}>
        ‹
      </button>
      {switching !== null ? (
        <span className="vault-rail-opening" role="status" data-testid="vault-rail-opening">
          {switching === ""
            ? t("vaultRail.openingWait")
            : t("vaultRail.opening", { vault: vaults?.find((vault) => vault.path === switching)?.name ?? "" })}
        </span>
      ) : null}
      {error ? (
        <span className="vault-rail-error" role="alert" data-testid="vault-rail-error">
          {error}
        </span>
      ) : null}
    </nav>
  );
}
