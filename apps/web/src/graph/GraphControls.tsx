/**
 * E1: the graph's control panel, like Obsidian's: Filters (tags,
 * attachments, existing files only, orphans), colour Groups (a query and
 * a colour each, in order: the first match wins) and Forces (#nadk3urm).
 */
import {
  DEFAULT_GRAPH_FORCES,
  GRAPH_CLUSTER_MODES,
  GRAPH_FORCE_RANGES,
  isDefaultGraphForces,
  type GraphClusterMode,
  type GraphFilters,
  type GraphForces,
  type GraphGroup,
  type GraphSettings,
} from "@gumply/core";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Icon } from "../components/Icon.js";
import { useT, type MessageKey } from "../i18n/index.js";
import { FALLBACK_GRAPH_PALETTE } from "./graph-model.js";
import { nextGroupColor } from "./graph-settings.js";

export interface GraphControlsProps {
  settings: GraphSettings;
  onChange: (next: GraphSettings) => void;
  onClose: () => void;
  /** #62tnekds: the graph shows as a list, so the forces (which only arrange the picture) wait. */
  listMode?: boolean;
  /** #yy347xgi (6): colours tags already use (palette hex), so a new group takes one no tag or group uses. */
  usedColors?: readonly string[];
  /** #9ig2rdw5: how many pages are pinned on the graph, and unpinning them all (Reset layout). */
  pinnedCount?: number;
  onResetLayout?: () => void;
  onUnpinAll?: () => void;
  /** #9ig2rdw5: "Keep dragged pages where I drop them" (on unless the user turned it off). */
  pinOnDrop?: boolean;
  onPinOnDropChange?: (next: boolean) => void;
  /** #xb4b54gr: the current "Group by" found no groups (e.g. links that don't form clear groups). */
  noGroups?: boolean;
}

type FilterFlag = Exclude<keyof GraphFilters, "search">;

/** #xb4b54gr: the "Group by" choices' labels. */
const CLUSTER_LABELS: Record<GraphClusterMode, MessageKey> = {
  links: "graph.panel.clustersLinks",
  folder: "graph.panel.clustersFolder",
  tag: "graph.panel.clustersTag",
  off: "graph.panel.clustersOff",
};

const FLAGS: Array<{ key: FilterFlag; label: MessageKey }> = [
  { key: "showTags", label: "graph.panel.showTags" },
  { key: "showAttachments", label: "graph.panel.showAttachments" },
  { key: "hideUnresolved", label: "graph.panel.existingOnly" },
  { key: "showOrphans", label: "graph.panel.showOrphans" },
];

const FORCES: Array<{ key: keyof GraphForces; label: MessageKey }> = [
  { key: "center", label: "graph.panel.forceCenter" },
  { key: "repel", label: "graph.panel.forceRepel" },
  { key: "linkStrength", label: "graph.panel.forceLinkStrength" },
  { key: "linkDistance", label: "graph.panel.forceLinkDistance" },
];

/** How long after the last key press a keyboard change is applied (five taps re-arrange once). */
export const FORCE_KEY_SETTLE_MS = 400;

/**
 * #nadk3urm: one force as a slider (a multiplier, shown as a percentage).
 * While it's dragged only the slider moves; the value is applied, and the
 * graph re-arranged, when it's let go (a 10k graph takes ~20 s to arrange):
 * - a drag: on the pointer's release anywhere in the window (Firefox and
 *   Safari don't always send it to the slider when it ends outside);
 * - keys: FORCE_KEY_SETTLE_MS after the last key press;
 * - at once when the slider loses focus or the panel closes.
 */
function ForceSlider({ name, label, value, onCommit }: { name: keyof GraphForces; label: MessageKey; value: number; onCommit: (value: number) => void }) {
  const t = useT();
  const labelId = useId();
  const [draft, setDraft] = useState<number | null>(null);
  const draftRef = useRef<number | null>(null);
  const keyTimer = useRef<number | null>(null);
  const valueRef = useRef(value);
  valueRef.current = value;
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;

  const commit = useCallback(() => {
    if (keyTimer.current !== null) {
      window.clearTimeout(keyTimer.current);
      keyTimer.current = null;
    }
    window.removeEventListener("pointerup", commit);
    window.removeEventListener("pointercancel", commit);
    const next = draftRef.current;
    if (next === null) return;
    draftRef.current = null;
    setDraft(null);
    if (next !== valueRef.current) onCommitRef.current(next);
  }, []);
  // A pending change isn't lost when the panel closes.
  useEffect(() => commit, [commit]);

  const shown = draft ?? value;
  const range = GRAPH_FORCE_RANGES[name];
  const percent = Math.round(shown * 100);
  return (
    <label className="graph-panel-slider">
      <span className="graph-panel-slider-label" id={labelId}>
        {t(label)}
      </span>
      <input
        type="range"
        data-testid={`graph-force-${name}`}
        aria-labelledby={labelId}
        min={range.min}
        max={range.max}
        step={range.step}
        value={shown}
        aria-valuetext={t(shown === DEFAULT_GRAPH_FORCES[name] ? "graph.panel.forceValueDefault" : "graph.panel.forceValue", { percent })}
        onChange={(event) => {
          draftRef.current = Number(event.target.value);
          setDraft(draftRef.current);
        }}
        onPointerDown={() => {
          window.addEventListener("pointerup", commit);
          window.addEventListener("pointercancel", commit);
        }}
        onKeyUp={() => {
          if (keyTimer.current !== null) window.clearTimeout(keyTimer.current);
          keyTimer.current = window.setTimeout(commit, FORCE_KEY_SETTLE_MS);
        }}
        onBlur={commit}
      />
      <span className="graph-panel-slider-value" aria-hidden="true">
        {t("graph.panel.forceValue", { percent })}
      </span>
    </label>
  );
}

export function GraphControls({ settings, onChange, onClose, listMode = false, usedColors = [], pinnedCount = 0, onResetLayout, onUnpinAll, pinOnDrop = true, onPinOnDropChange, noGroups = false }: GraphControlsProps) {
  const t = useT();
  const [filtersOpen, setFiltersOpen] = useState(true);
  const [groupsOpen, setGroupsOpen] = useState(true);
  // Collapsed at first, as in Obsidian: most people never change the forces.
  const [forcesOpen, setForcesOpen] = useState(false);
  const setForce = (key: keyof GraphForces, value: number) => onChange({ ...settings, forces: { ...settings.forces, [key]: value } });

  const setFlag = (key: FilterFlag, value: boolean) => onChange({ ...settings, filters: { ...settings.filters, [key]: value } });
  const setGroups = (groups: GraphGroup[]) => onChange({ ...settings, groups });
  const editGroup = (index: number, patch: Partial<GraphGroup>) =>
    setGroups(settings.groups.map((group, at) => (at === index ? { ...group, ...patch } : group)));
  const moveGroup = (index: number, by: number) => {
    const groups = [...settings.groups];
    const [group] = groups.splice(index, 1);
    groups.splice(index + by, 0, group!);
    setGroups(groups);
  };
  // #yy347xgi (6): a new group's colour is one no group and no tag uses yet, and its query takes the keyboard.
  const [focusNewGroup, setFocusNewGroup] = useState(false);
  const groupsRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!focusNewGroup) return;
    setFocusNewGroup(false);
    const queries = groupsRef.current?.querySelectorAll<HTMLInputElement>('[data-testid="graph-group-query"]');
    queries?.[queries.length - 1]?.focus();
  }, [focusNewGroup, settings.groups.length]);
  const addGroup = () => {
    setGroups([...settings.groups, { query: "", color: nextGroupColor([...settings.groups.map((group) => group.color), ...usedColors], FALLBACK_GRAPH_PALETTE) }]);
    setFocusNewGroup(true);
  };

  return (
    <aside className="graph-panel" data-testid="graph-controls" aria-label={t("graph.panel.title")}>
      <div className="graph-panel-head">
        <p className="graph-panel-title">{t("graph.panel.title")}</p>
        <button type="button" className="graph-panel-close" aria-label={t("graph.panel.close")} data-tooltip={t("graph.panel.close")} onClick={onClose}>
          <Icon name="x" size={14} />
        </button>
      </div>

      <section className="graph-panel-section">
        <button type="button" className="graph-panel-section-toggle" aria-expanded={filtersOpen} onClick={() => setFiltersOpen((open) => !open)}>
          <span className={`graph-panel-chevron${filtersOpen ? " is-open" : ""}`} aria-hidden="true">›</span>
          {t("graph.panel.filters")}
        </button>
        {filtersOpen ? (
          <div className="graph-panel-body">
            {FLAGS.map((flag) => (
              <label key={flag.key} className="graph-panel-toggle">
                <span>{t(flag.label)}</span>
                <input
                  type="checkbox"
                  role="switch"
                  data-testid={`graph-filter-${flag.key}`}
                  checked={settings.filters[flag.key]}
                  onChange={(event) => setFlag(flag.key, event.target.checked)}
                />
              </label>
            ))}
          </div>
        ) : null}
      </section>

      <section className="graph-panel-section">
        <div className="graph-panel-body">
          <label className="graph-panel-toggle graph-panel-select-row">
            <span>{t("graph.panel.clusters")}</span>
            <select
              className="graph-panel-select"
              data-testid="graph-clusters"
              value={settings.clusterBy}
              onChange={(event) => onChange({ ...settings, clusterBy: event.target.value as GraphClusterMode })}
            >
              {GRAPH_CLUSTER_MODES.map((mode) => (
                <option key={mode} value={mode}>
                  {t(CLUSTER_LABELS[mode])}
                </option>
              ))}
            </select>
          </label>
          {noGroups && settings.clusterBy !== "off" ? (
            <p className="graph-panel-hint" role="status" data-testid="graph-clusters-none">
              {t(settings.clusterBy === "links" ? "graph.panel.clustersNoneLinks" : "graph.panel.clustersNone")}
            </p>
          ) : (
            <p className="graph-panel-hint">{t("graph.panel.clustersHint")}</p>
          )}
        </div>
      </section>

      <section className="graph-panel-section">
        <button type="button" className="graph-panel-section-toggle" aria-expanded={groupsOpen} onClick={() => setGroupsOpen((open) => !open)}>
          <span className={`graph-panel-chevron${groupsOpen ? " is-open" : ""}`} aria-hidden="true">›</span>
          {t("graph.panel.groups")}
        </button>
        {groupsOpen ? (
          <div className="graph-panel-body" ref={groupsRef}>
            {settings.groups.length === 0 ? <p className="graph-panel-hint">{t("graph.panel.noGroups")}</p> : null}
            <datalist id="graph-group-colors">
              {FALLBACK_GRAPH_PALETTE.map((color) => (
                <option key={color} value={color} />
              ))}
            </datalist>
            {settings.groups.map((group, index) => (
              <div key={index} className="graph-group-row" data-testid="graph-group">
                <input
                  type="color"
                  className="graph-group-color"
                  list="graph-group-colors"
                  aria-label={t("graph.panel.groupColor")}
                  value={group.color}
                  onChange={(event) => editGroup(index, { color: event.target.value.toLowerCase() })}
                />
                <input
                  type="text"
                  className="graph-group-query"
                  data-testid="graph-group-query"
                  spellCheck={false}
                  placeholder={t("graph.panel.groupQuery")}
                  aria-label={t("graph.panel.groupQueryLabel")}
                  value={group.query}
                  onChange={(event) => editGroup(index, { query: event.target.value })}
                />
                <button type="button" className="graph-group-button" aria-label={t("graph.panel.moveUp")} data-tooltip={t("graph.panel.moveUp")} disabled={index === 0} onClick={() => moveGroup(index, -1)}>
                  ↑
                </button>
                <button
                  type="button"
                  className="graph-group-button"
                  aria-label={t("graph.panel.moveDown")}
                  data-tooltip={t("graph.panel.moveDown")}
                  disabled={index === settings.groups.length - 1}
                  onClick={() => moveGroup(index, 1)}
                >
                  ↓
                </button>
                <button
                  type="button"
                  className="graph-group-button"
                  aria-label={t("graph.panel.removeGroup")}
                  data-tooltip={t("graph.panel.removeGroup")}
                  onClick={() => setGroups(settings.groups.filter((_, at) => at !== index))}
                >
                  <Icon name="x" size={12} />
                </button>
              </div>
            ))}
            <button type="button" className="button-secondary graph-group-add" data-testid="graph-group-add" onClick={addGroup}>
              <Icon name="plus" size={14} /> {t("graph.panel.newGroup")}
            </button>
            <p className="graph-panel-hint">{t("graph.panel.groupsHint")}</p>
          </div>
        ) : null}
      </section>

      {listMode ? (
        // #62tnekds: forces only arrange the picture; the list doesn't use them, so they wait for the graph.
        <section className="graph-panel-section">
          <p className="graph-panel-hint" data-testid="graph-forces-in-list">{t("graph.list.forcesOff")}</p>
        </section>
      ) : (
      <section className="graph-panel-section">
        <button
          type="button"
          className="graph-panel-section-toggle"
          data-testid="graph-forces-toggle"
          aria-expanded={forcesOpen}
          onClick={() => setForcesOpen((open) => !open)}
        >
          <span className={`graph-panel-chevron${forcesOpen ? " is-open" : ""}`} aria-hidden="true">›</span>
          {t("graph.panel.forces")}
        </button>
        {forcesOpen ? (
          <div className="graph-panel-body">
            <label className="graph-panel-toggle">
              <span>{t("graph.panel.weightless")}</span>
              <input
                type="checkbox"
                role="switch"
                data-testid="graph-weightless"
                checked={settings.weightless}
                onChange={(event) => onChange({ ...settings, weightless: event.target.checked })}
              />
            </label>
            {FORCES.map((force) => (
              <ForceSlider key={force.key} name={force.key} label={force.label} value={settings.forces[force.key]} onCommit={(value) => setForce(force.key, value)} />
            ))}
            <button
              type="button"
              className="button-secondary graph-forces-reset"
              data-testid="graph-forces-reset"
              disabled={isDefaultGraphForces(settings.forces)}
              onClick={() => onChange({ ...settings, forces: DEFAULT_GRAPH_FORCES })}
            >
              {t("graph.panel.forcesReset")}
            </button>
            {onResetLayout ? (
              <div className="graph-pins-section" data-testid="graph-pins-section">
                {onPinOnDropChange ? (
                  <label className="graph-panel-toggle">
                    <span>{t("graph.panel.pinOnDrop")}</span>
                    <input type="checkbox" role="switch" data-testid="graph-pin-on-drop" checked={pinOnDrop} onChange={(event) => onPinOnDropChange(event.target.checked)} />
                  </label>
                ) : null}
                <p className="graph-pins-line" data-testid="graph-pins-count">
                  {pinnedCount === 0 ? t("graph.panel.pinnedNone") : t("graph.panel.pinnedCount", { count: pinnedCount })}
                  {pinnedCount > 0 && onUnpinAll ? (
                    <>
                      {" · "}
                      <button type="button" className="link-button" data-testid="graph-unpin-all" onClick={onUnpinAll}>
                        {t("graph.panel.unpinAll")}
                      </button>
                    </>
                  ) : null}
                </p>
                <button type="button" className="button-secondary graph-forces-reset" data-testid="graph-layout-reset" onClick={onResetLayout}>
                  {t("graph.panel.layoutReset")}
                </button>
              </div>
            ) : null}
            <p className="graph-panel-hint">{t("graph.panel.forcesHint")}</p>
          </div>
        ) : null}
      </section>
      )}
    </aside>
  );
}
