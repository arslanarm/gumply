/** Public API of `@gumply/core`. */

export const APP_NAME = "Gumply";
export const CORE_VERSION = "1.1.0-rc.15";

export type {
  ApiError,
  ConflictAttachment,
  ConflictBackup,
  ConflictCopy,
  ConflictDiff,
  ConflictKeep,
  ConflictResolveInput,
  ConflictResolveResult,
  ConflictsList,
  PossibleCopy,
  Attachment,
  VaultImage,
  LinkableFile,
  Backlink,
  BoardDocument,
  BoardUpdateResult,
  DeletePageResult,
  DeleteSource,
  Embed,
  EmbedKind,
  GraphData,
  TagCount,
  GraphNode,
  HealthResponse,
  LinkEdge,
  Page,
  PageId,
  PageKind,
  PageMeta,
  PageUpdateResult,
  RestoreResult,
  SearchResult,
  TrashedDocument,
  TrashedPage,
  TrashItem,
  LinkMentionsInput,
  LinkMentionsResult,
  PageMentions,
  GallerySort,
  GalleryPage,
  GalleryItem,
  GalleryResponse,
} from "./types.js";

export {
  GALLERY_PAGE_LIMIT,
  GALLERY_LIMIT,
  GALLERY_LIMIT_MAX,
  queryGallery,
  rankGallery,
  pageGallery,
  type GallerySource,
  type GallerySourcePage,
  type GalleryQuery,
} from "./gallery.js";

export { imageDimensions, type ImageSize } from "./image-size.js";

export {
  childPageId,
  isValidPageId,
  pageFilePath,
  pageSegment,
  parentOf,
  pathToPageId,
  slugify,
  legacySlugTitle,
  titleFromId,
  uniqueId,
} from "./ids.js";

export {
  canonicalYaml,
  editFrontmatterYaml,
  frontmatterKeys,
  orderedFrontmatterYaml,
  parseNoteTemplate,
  YAML_EMPTY,
  serializeNoteLike,
  type NoteTemplate,
} from "./note-template.js";

export {
  frontmatterKey,
  frontmatterValue,
  matchKeyLine,
  isAliasesKey,
  isTagsKey,
  normalizeTags,
  parseFrontmatter,
  serializeFrontmatter,
  serializeNote,
  type Frontmatter,
  type ParsedNote,
} from "./frontmatter.js";

export {
  collectLinkEdges,
  extractPageLinks,
  extractTags,
  extractWikilinks,
  formatBoardEmbed,
  formatPageEmbed,
  isBaseTarget,
  isBoardTarget,
  hasAttachmentExtension,
  makeSnippet,
  maskCode,
  resolveWikilink,
  rewriteWikilinkFolder,
  rewriteWikilinkTargets,
  type RewriteResult,
  type WikiLink,
} from "./links.js";

export { parseEmbeds } from "./embeds.js";
export {
  allowsWebEmbed,
  clampWebEmbedHeight,
  decodeHtmlEntities,
  formatWebEmbed,
  isLocalHostname,
  readWebEmbed,
  resizeWebEmbed,
  setWebEmbedSrc,
  webEmbedUrl,
  webPageUrl,
  WEB_EMBED_DEFAULT_HEIGHT,
  WEB_EMBED_MAX_HEIGHT,
  WEB_EMBED_MIN_HEIGHT,
  WEB_PAGE_KEY,
  type WebEmbed,
  type WebEmbedAddress,
  type WebEmbedRefusal,
} from "./web-embeds.js";
export { expandGraphLinks, indexGraphLinks, type IndexedGraphData } from "./graph-links.js";
export { linkSnippet, markdownLinks, plainText, type MarkdownLink } from "./plain-text.js";
export { findFolded, findFoldedRanges, foldAccents, startsAtWord, type FoldedRange } from "./search-fold.js";
export {
  formatWikilink,
  linkTargetFor,
  pageBasename,
  rewriteLinksToPage,
  type LinkTarget,
} from "./link-target.js";
export {
  ATTACHMENTS_DIR,
  attachmentHref,
  encodeHref,
  isAttachmentPath,
  looksLikeAttachmentHref,
  markdownPageLinks,
  relinkPageFile,
  normaliseVaultPath,
  noteFolder,
  relinkAttachments,
  relinkFolderFiles,
  resolveAttachmentHref,
  type RelinkOptions,
} from "./attachment-paths.js";
export {
  CANVAS_PRESET_COLORS,
  CanvasParseError,
  GUMPLY_SHAPES,
  canvasAttachments,
  canvasBounds,
  canvasId,
  canvasLinks,
  canvasMeta,
  canvasNodeKind,
  canvasText,
  emptyCanvas,
  gumplyNodeData,
  isGumplyBoard,
  isPresetColor,
  parseCanvas,
  rewriteCanvas,
  serializeCanvas,
  withCanvasMeta,
  type CanvasBoard,
  type CanvasColor,
  type CanvasEdge,
  type CanvasEnd,
  type CanvasFileNode,
  type CanvasGroupNode,
  type CanvasLink,
  type CanvasLinkNode,
  type CanvasNode,
  type CanvasNodeKind,
  type CanvasPresetColor,
  type CanvasRewrite,
  type CanvasSide,
  type CanvasTextNode,
  type GumplyBoardData,
  type GumplyNodeData,
  type GumplyShape,
  type InkPoint,
} from "./canvas.js";
export {
  embeddedMarkdown,
  headingKey,
  newBlockId,
  pageBlock,
  pageBlockIds,
  pageHeadings,
  pageSection,
  parseEmbedPart,
  type EmbedPart,
  type OutlineBlock,
  type OutlineHeading,
} from "./page-embeds.js";
export * from "./bases/index.js";

export {
  findInlineTags,
  isTagLike,
  isValidTagName,
  renamedTag,
  renameInlineTag,
  renameTagList,
  tagMatches,
  type InlineTag,
  type TagRewrite,
} from "./tags.js";

export {
  coercePropertyValue,
  convertPropertyValue,
  HEADER_KEYS,
  inferPropertyType,
  isPropertyType,
  isValidPropertyKey,
  PROPERTY_TYPES,
  propertyValueMatches,
  tagsValueIssue,
  type PropertiesPatch,
  type Property,
  type PropertyInfo,
  type PropertyType,
  type PropertyValue,
  type TagsValueIssue,
} from "./properties.js";

export {
  DEFAULT_DAILY_SETTINGS,
  DEFAULT_TEMPLATE_SETTINGS,
  dailyNoteDay,
  dailyNoteId,
  dateFromDay,
  formatMomentDate,
  parseMomentDate,
  renderTemplate,
  type DailyNoteSettings,
  type TemplateContext,
  type TemplateSettings,
} from "./templates.js";
export { patchCanvasFile } from "./canvas-patch.js";
export {
  emptyPageInk,
  MAX_PAGE_INK_BYTES,
  PAGE_INK_VERSION,
  PAGE_SHAPE_KINDS,
  pageInkArrowOutline,
  pageInkLineOutline,
  pageInkOutlineBounds,
  pageInkShapeOutline,
  parsePageInk,
  serializePageInk,
  type PageInkDocument,
  type PageInkPoint,
  type PageInkRange,
  type PageInkRect,
  type PageShapeKind,
  type PageInkStroke,
} from "./page-ink.js";
export {
  encodePropertyValue,
  propertyLinks,
  propertyLinkSpans,
  type PropertyFileLink,
  type PropertyLinks,
  type PropertyLinkSpan,
  type PropertyLinkStyle,
  type PropertyPageLink,
} from "./property-links.js";
export { LinkFileIndex, isLinkableFile, obsidianFileLinks, resolveLinkedFile, shortestLinkText } from "./link-files.js";
export { linkSourceFolder, pickLinkTarget, preferredLinkPath } from "./link-order.js";
export { isWholeWikilink, isWikilinkInner, WIKILINK_INNER, WIKILINK_PART, WIKILINK_TARGET, WIKILINK_UNESCAPED, wikilinkTargetPart } from "./wikilink-syntax.js";
export { graphItemPath, matchesGraphQuery, parseGraphQuery, type GraphQuery, type GraphQueryItem, type GraphQueryOp, type GraphQueryTerm } from "./graph-query.js";
export {
  DEFAULT_GRAPH_FILTERS,
  DEFAULT_GRAPH_SETTINGS,
  fromObsidianGraph,
  MAX_GRAPH_GROUPS,
  MAX_GRAPH_QUERY,
  normalizeGraphSettings,
  mergeGraphSettings,
  obsidianColor,
  DEFAULT_GRAPH_FORCES,
  DEFAULT_GRAPH_WEIGHTLESS,
  GRAPH_FORCE_KEYS,
  GRAPH_FORCE_RANGES,
  isDefaultGraphForces,
  normalizeGraphForces,
  type GraphForces,
  type GraphFilters,
  type GraphGroup,
  type GraphSettings,
  type GraphSettingsResponse,
  type GraphSettingsSource,
} from "./graph-settings.js";
export {
  DEFAULT_MCP_SETTINGS,
  isMcpAccess,
  MCP_ACCESS_LEVELS,
  MCP_AUDIT_PATH,
  MCP_SETTINGS_PATH,
  parseMcpAuditLog,
  parseMcpSettings,
  serializeMcpSettings,
  type McpAccess,
  type McpAuditEntry,
  type McpLaunchCommand,
  type McpSettings,
  type McpSettingsPatch,
  type McpSettingsResponse,
} from "./mcp-settings.js";

export {
  isUpdateMode,
  pickUpdateState,
  UPDATE_MODES,
  type DesktopUpdatesSettingsPatch,
  type DesktopUpdatesState,
  type UpdateInstallKind,
  type UpdateMode,
  type UpdateStatus,
} from "./desktop-updates.js";

export {
  NOTION_IMPORT_LIMITS,
  formatImportLimit,
  notionReportMarkdown,
  notionUrlId,
  planNotionImport,
  skipEntry,
  stripNotionId,
  type NotionEntry,
  type NotionImportOptions,
  type NotionImportPlan,
  type NotionImportReport,
  type NotionPlannedDatabase,
  type NotionPlannedFile,
} from "./notion-import.js";
export { KANBAN_MAX_GROUPS, notionBaseSource, parseCsv, parseNotionDate } from "./notion-databases.js";
export {
  NOTION_REPORT_LANGUAGES,
  notionReportLanguage,
  notionReportStrings,
  notionSkipReason,
  type NotionReportLanguage,
  type NotionReportStrings,
  type NotionSkipCode,
  type NotionSkipParams,
} from "./notion-report-strings.js";
export { headingRenames, rewriteHeadingLinks, rewriteHeadingSubpath, type HeadingRename } from "./heading-rename.js";
export { findMentions, linkMentions, mentionableText, mentionLink, mentionSnippet, mentionTerms, mentionWords, type MentionMatch } from "./mentions.js";

export {
  coverValue,
  PAGE_COLORS,
  PAGE_BACKGROUND_GRADIENTS,
  PAGE_GRADIENTS,
  PAGE_LOOK_KEYS,
  backgroundValue,
  pageLook,
  parseBackground,
  parseCover,
  type PageBackground,
  type PageBackgroundGradient,
  type PageColor,
  type PageCover,
  type PageGradient,
  type PageLook,
} from "./page-look.js";
export {
  conflictBackupOf,
  conflictCopyOf,
  possibleCopyOf,
  sharedRatio,
  POSSIBLE_COPY_MIN_SHARED,
  type ConflictBackupKind,
  type ConflictBackupName,
  type ConflictCopyName,
  type ConflictTool,
  type PossibleCopyName,
} from "./sync-conflicts.js";
export { mergeRenameLinks } from "./rename-merge.js";

export {
  CONFLICT_DEVICE_MAX,
  CONFLICT_NAME_MAX,
  cleanConflictDevice,
  conflictCopyName,
  gumplyConflictCopyOf,
  type GumplyConflictCopyName,
} from "./conflict-copy.js";
