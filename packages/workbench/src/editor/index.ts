import "../styles/tokens.css";
import "../styles/icons.css";
import "../styles/ui.css";
import "../styles/editor.css";

export {
  CodeEditor,
  type CodeEditorAdapterProps,
  type CodeEditorCommonProps,
  type CodeEditorProps,
  type CodeEditorSessionProps,
  type EditorRevealTarget,
  type EditorSessionAttachment,
} from "./code-editor";
export { EditorTabBar, type EditorTabBarProps } from "./editor-tab-bar";
export { EditorWorkbench, type EditorWorkbenchProps } from "./editor-workbench";
export { languageIdForPath, languageLabelForPath } from "./utils/language";
export {
  DEFAULT_MAX_ANALYSIS_BYTES,
  DEFAULT_MAX_MINIMAP_BYTES,
  documentAnalysisAllowed,
  documentFeatureTier,
  MI_CODE_UNITS,
  type DocumentFeatureTierResult,
} from "./utils/large-file";
export { createWorkbenchEditorPlugins, type WorkbenchEditorPluginOptions } from "./utils/plugins";
export { clampRestoredScroll, capOverscrollTop, scrollPositionFromSnapshot } from "./utils/scroll";
export { buildWorkbenchEditorTheme } from "./utils/theme";
export {
  discardDocumentDraft,
  getDirtyDocumentSnapshots,
  getDocumentDraft,
  getOpenDocumentDraftIds,
  isDraftEntryDirty,
  loadDocumentDraft,
  lockDocumentPaths,
  persistDocumentDraft,
  resolveDocumentConflict,
  seedDocumentDraft,
  subscribeDocumentDraft,
  subscribeDraftStore,
  syncDocumentDraftFromDisk,
  type CommitRenameResult,
  type DirtyDocumentSnapshot,
  type DocumentDraftEntry,
  type DocumentMoveLockHandle,
  type DraftOperationError,
  type DraftOperationResult,
  type DraftStoreChangeEvent,
  type PersistDraftOptions,
  type ReconciledMoveState,
  type SyncDiskResult,
} from "./utils/draft-store";
