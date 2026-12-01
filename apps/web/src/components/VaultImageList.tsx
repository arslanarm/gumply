/**
 * The vault's images as a searchable grid, shared by the page-cover picker and
 * the gallery/carousel Add chooser. Keeping one list here means both pickers
 * show the same files, search and empty states.
 */
import type { VaultImage } from "@gumply/core";
import { fileUrl } from "../api/client.js";
import { useT } from "../i18n/index.js";

/** Above this many images the list gets a search box. */
export const VAULT_SEARCH_FROM = 30;

/** The images matching the search (name or folder), in the server's order. */
export function filterVaultImages(images: readonly VaultImage[], query: string): VaultImage[] {
  const needle = query.trim().toLowerCase();
  return needle ? images.filter((item) => item.path.toLowerCase().includes(needle)) : [...images];
}

export interface VaultImageListProps {
  images: VaultImage[] | null;
  query: string;
  onQuery: (query: string) => void;
  /** The chosen paths, for a multi-select list. Omit for single-select. */
  selected?: ReadonlySet<string>;
  onChoose: (image: VaultImage) => void;
  /** Test id prefix: `<prefix>-search`, `<prefix>-<path>`, `<prefix>-no-match`. */
  prefix: string;
  itemRef?: (path: string, element: HTMLButtonElement | null) => void;
}

export function VaultImageList({ images, query, onQuery, selected, onChoose, prefix, itemRef }: VaultImageListProps) {
  const t = useT();
  const visible = images === null ? [] : filterVaultImages(images, query);
  return (
    <div className="cover-picker-body">
      {images !== null && images.length > VAULT_SEARCH_FROM ? (
        <input
          className="cover-picker-input cover-vault-search"
          data-testid={`${prefix}-search`}
          type="search"
          value={query}
          placeholder={t("cover.searchImages")}
          aria-label={t("cover.searchImages")}
          onChange={(event) => onQuery(event.target.value)}
        />
      ) : null}
      {images === null ? null : images.length === 0 ? (
        <p className="cover-picker-note">{t("cover.noImages")}</p>
      ) : visible.length === 0 ? (
        <p className="cover-picker-note" data-testid={`${prefix}-no-match`}>
          {t("cover.noMatch", { query: query.trim() })}
        </p>
      ) : (
        <div className="cover-vault-grid">
          {visible.map((item) => {
            const picked = selected?.has(item.path) ?? false;
            return (
              <button
                key={item.path}
                type="button"
                ref={(element) => itemRef?.(item.path, element)}
                className={`cover-vault-item${picked ? " is-selected" : ""}`}
                data-testid={`${prefix}-${item.path}`}
                aria-label={item.path}
                aria-pressed={selected ? picked : undefined}
                data-tooltip={item.path}
                onClick={() => onChoose(item)}
              >
                <img src={fileUrl(item.path)} alt="" loading="lazy" draggable={false} />
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
