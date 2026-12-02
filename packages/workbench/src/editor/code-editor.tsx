import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FocusEventHandler,
  type KeyboardEvent,
  type KeyboardEventHandler,
  type MouseEventHandler,
  type ReactNode,
} from "react";
import {
  dismissSoftKeyboardOnTouchActivation,
  type ActivationFocusDecision,
  type DocumentConflict,
  type DocumentId,
  type EditorDocumentAdapter,
  type WriteOutcome,
} from "../core/index";
import { useViewportMode } from "../core/react/index";
import { observeWorkbenchTheme, type ThemeVersionSource } from "../tokens/index";
import { cx } from "../ui/index";
import {
  createEditorBufferSession,
  createEditorViewSession,
  type EditorBufferSession,
  type EditorTextBuffer,
} from "@singapore-editor/core";
import type {
  Editor,
  EditorOptions,
  EditorPlugin,
  EditorScrollPosition,
  EditorState,
} from "@singapore-editor/dom";
import type { EditorTheme } from "@singapore-editor/core";
import type { FoldGutterIcon } from "@singapore-editor/gutters";
import type { HighlightingService, HighlightingThemeSource } from "@singapore-editor/highlighting";
import { useEditor, useEditorSelector, type ReactEditorStoreSnapshot } from "@singapore-editor/react";
import { bindLspDocumentPaths } from "./lsp/document-path";
import {
  getDocumentDraft,
  isDraftEntryDirty,
  loadDocumentDraft,
  persistDocumentDraft,
  resolveDocumentConflict,
  subscribeDocumentDraft,
  type DocumentDraftEntry,
} from "./utils/draft-store";
import { languageIdForPath } from "./utils/language";
import { DEFAULT_MAX_ANALYSIS_BYTES, documentFeatureTier } from "./utils/large-file";
import { createWorkbenchEditorPlugins } from "./utils/plugins";
import { clampRestoredScroll } from "./utils/scroll";
import { buildWorkbenchEditorTheme } from "./utils/theme";

export interface EditorSessionAttachment {
  readonly session: EditorBufferSession;
  /** Stable identity passed to Singapore (null for detached drafts so LSP ignores them). */
  readonly documentId: string | null;
  /** Canonical path used for default Workbench LSP URI resolution. */
  readonly path?: string;
  readonly languageId?: string | null;
  readonly scrollPosition?: EditorScrollPosition;
}

export interface EditorRevealTarget {
  readonly line?: number;
  readonly column?: number;
  readonly focus?: boolean;
  readonly seq: number;
}

export interface CodeEditorCommonProps {
  readonly readOnly?: boolean;
  readonly themeOverride?: EditorTheme;
  readonly themeVersion?: ThemeVersionSource;
  readonly fontFamily?: string;
  readonly fontSize?: number;
  readonly lineHeight?: number;
  readonly gutterLeadingInset?: number;
  readonly scrollPastEnd?: boolean;
  readonly wordWrap?: boolean;
  readonly wordWrapBreak?: EditorOptions["wordWrapBreak"];
  readonly cursorLineHighlight?: EditorOptions["cursorLineHighlight"];
  readonly narrowViewport?: boolean;
  /**
   * Syntax highlighting configuration. Enabled by default when `analysisAllowed` is true;
   * pass `false` to disable or a custom `HighlightingService` instance.
   */
  readonly highlighting?: false | HighlightingService;
  readonly highlightingTheme?: HighlightingThemeSource;
  readonly foldIcons?: {
    readonly expandedIcon?: FoldGutterIcon;
    readonly collapsedIcon?: FoldGutterIcon;
  };
  readonly includeMergeConflict?: boolean;
  readonly extraPlugins?: readonly EditorPlugin[];
  readonly onEditorReady?: (editor: Editor | null) => void;
  readonly onChange?: (state: EditorState, editor: Editor) => void;
  readonly onBlur?: FocusEventHandler<HTMLDivElement>;
  readonly onContextMenu?: MouseEventHandler<HTMLDivElement>;
  readonly onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  readonly className?: string;
  readonly hostClassName?: string;
  readonly hostTestId?: string;
}

export interface CodeEditorAdapterProps extends CodeEditorCommonProps {
  readonly adapter: EditorDocumentAdapter;
  readonly documentId: DocumentId;
  readonly session?: never;
  readonly path?: string;
  readonly active?: boolean;
  /** Immutable per-activation focus decision carried from tab/tree/command activation. */
  readonly focusDecision?: ActivationFocusDecision;
  /** Monotonic activation revision so re-selecting the same tab re-applies desktop focus. */
  readonly focusSeq?: number;
  readonly reveal?: EditorRevealTarget | null;
  readonly initialScrollPosition?: EditorScrollPosition;
  readonly onBeforeDetach?: (
    attachment: EditorSessionAttachment,
    scrollPosition: EditorScrollPosition,
  ) => void;
  readonly onAttached?: (editor: Editor, attachment: EditorSessionAttachment) => void;
  readonly onDetached?: (editor: Editor) => void;
  readonly onDirtyChange?: (documentId: DocumentId, dirty: boolean) => void;
  readonly onSave?: (documentId: DocumentId) => void;
  readonly onWriteConflict?: (
    documentId: DocumentId,
    outcome: Extract<WriteOutcome, { readonly written: false }>,
  ) => void;
  readonly onScrollChange?: (documentId: DocumentId, position: EditorScrollPosition) => void;
  readonly onCursorChange?: (cursor: { readonly row: number; readonly column: number }) => void;
}

export interface CodeEditorSessionProps extends CodeEditorCommonProps {
  /** Currently attached session, or `null` when no file is open (detaches without unmounting the editor). */
  readonly session: EditorSessionAttachment | null;
  readonly adapter?: never;
  readonly documentId?: never;
  readonly reveal?: EditorRevealTarget | null;
  readonly onBeforeDetach?: (
    attachment: EditorSessionAttachment,
    scrollPosition: EditorScrollPosition,
  ) => void;
  readonly onAttached?: (editor: Editor, attachment: EditorSessionAttachment) => void;
  readonly onDetached?: (editor: Editor) => void;
  readonly emptyState?: ReactNode;
}

export type CodeEditorProps = CodeEditorAdapterProps | CodeEditorSessionProps;

interface DraftViewSnapshot {
  readonly buffer: EditorTextBuffer;
  readonly languageId: string | undefined;
  readonly readOnly: boolean;
  readonly analysisAllowed: boolean;
  readonly largeFileMiB: number;
  readonly dirty: boolean;
  readonly hasBuffer: boolean;
  readonly resolvingConflict: boolean;
  readonly missing: boolean;
  readonly conflict: DocumentConflict | undefined;
  readonly error: DocumentDraftEntry["error"];
}

interface CodeEditorSurfaceProps extends CodeEditorCommonProps {
  readonly attachment: EditorSessionAttachment | null;
  readonly documentIdAttr?: string;
  readonly languageIdAttr?: string | null;
  readonly analysisAllowed: boolean;
  readonly status: "loading" | "ready" | "missing" | "error" | "empty";
  readonly active?: boolean;
  readonly inputLabel?: string;
  readonly focusDecision?: ActivationFocusDecision;
  readonly focusSeq?: number;
  readonly reveal?: EditorRevealTarget | null;
  readonly preserveBufferScroll?: boolean;
  readonly onBeforeDetach?: (
    attachment: EditorSessionAttachment,
    scrollPosition: EditorScrollPosition,
  ) => void;
  readonly onAttached?: (editor: Editor, attachment: EditorSessionAttachment) => void;
  readonly onDetached?: (editor: Editor) => void;
  readonly onScroll?: (position: EditorScrollPosition) => void;
  readonly onContainerKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  readonly bannerSlot?: ReactNode;
  readonly stateSlot?: ReactNode;
}

const selectEditorInstance = (snapshot: ReactEditorStoreSnapshot): Editor | null => snapshot.editor;

function isAdapterProps(props: CodeEditorProps): props is CodeEditorAdapterProps {
  return "adapter" in props && props.adapter !== undefined;
}

function computeRevealOffset(session: EditorBufferSession, line: number, column: number | undefined): number {
  const snapshot = session.getTextSnapshot();
  const row = Math.max(0, Math.min(line - 1, snapshot.lineCount - 1));
  const range = snapshot.lineRange(row);
  return Math.min(range.start + Math.max(0, (column ?? 1) - 1), range.end);
}

function applyClampedRestoredScroll(
  editor: Editor,
  savedScroll: EditorScrollPosition | undefined,
  hostHeight: number,
): void {
  if (savedScroll?.top === undefined) return;
  const clamped = clampRestoredScroll(savedScroll, editor.getContentHeight(), hostHeight);
  if (!clamped || clamped.top === editor.getScrollPosition().top) return;
  editor.setScrollPosition(clamped);
}

function sameDraftViewSnapshot(prev: DraftViewSnapshot | null, next: DraftViewSnapshot | null): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  return (
    prev.buffer === next.buffer &&
    prev.languageId === next.languageId &&
    prev.readOnly === next.readOnly &&
    prev.analysisAllowed === next.analysisAllowed &&
    prev.largeFileMiB === next.largeFileMiB &&
    prev.dirty === next.dirty &&
    prev.hasBuffer === next.hasBuffer &&
    prev.resolvingConflict === next.resolvingConflict &&
    prev.missing === next.missing &&
    prev.conflict === next.conflict &&
    prev.error === next.error
  );
}

function useDraftViewSnapshot(
  adapter: EditorDocumentAdapter,
  documentId: DocumentId,
  maxAnalysisBytes: number,
): DraftViewSnapshot | null {
  const cachedRef = useRef<DraftViewSnapshot | null>(null);

  const subscribe = useMemo(
    () => (onStoreChange: () => void) => subscribeDocumentDraft(adapter, documentId, onStoreChange),
    [adapter, documentId],
  );

  const getSnapshot = (): DraftViewSnapshot | null => {
    const entry = getDocumentDraft(adapter, documentId);
    if (!entry) {
      cachedRef.current = null;
      return null;
    }
    const tier = documentFeatureTier(entry.byteLength, maxAnalysisBytes);
    const next: DraftViewSnapshot = {
      buffer: entry.buffer,
      languageId: entry.languageId,
      readOnly: Boolean(entry.readOnly),
      analysisAllowed: tier.analysisAllowed,
      largeFileMiB: tier.analysisAllowed ? 0 : Math.round(entry.byteLength / (1024 * 1024)),
      dirty: isDraftEntryDirty(entry),
      hasBuffer: entry.hasBuffer,
      resolvingConflict: entry.resolvingConflict,
      missing: entry.missing,
      conflict: entry.conflict,
      error: entry.error,
    };
    if (sameDraftViewSnapshot(cachedRef.current, next)) {
      return cachedRef.current;
    }
    cachedRef.current = next;
    return next;
  };

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function createAttachmentState() {
  let attachment: EditorSessionAttachment | null = null;
  const scrollByBuffer = new WeakMap<EditorTextBuffer, EditorScrollPosition>();
  return {
    get: () => attachment,
    set(next: EditorSessionAttachment | null) {
      attachment = next;
    },
    saveScroll(current: EditorSessionAttachment, scroll: EditorScrollPosition) {
      scrollByBuffer.set(current.session.buffer, scroll);
    },
    getScroll(next: EditorSessionAttachment): EditorScrollPosition | undefined {
      return scrollByBuffer.get(next.session.buffer);
    },
    resolvePath(documentId: string) {
      return attachment?.documentId === documentId ? attachment.path : undefined;
    },
  };
}

function CodeEditorSurface({
  attachment,
  documentIdAttr,
  languageIdAttr,
  analysisAllowed,
  status,
  active = true,
  readOnly = false,
  themeOverride,
  themeVersion,
  fontFamily,
  fontSize = 13,
  lineHeight = 20,
  gutterLeadingInset,
  scrollPastEnd = true,
  wordWrap = false,
  wordWrapBreak = "word",
  cursorLineHighlight,
  narrowViewport: narrowProp,
  highlighting,
  highlightingTheme,
  foldIcons,
  includeMergeConflict = false,
  extraPlugins,
  inputLabel,
  focusDecision,
  focusSeq = 0,
  reveal,
  preserveBufferScroll = false,
  onBeforeDetach,
  onAttached,
  onDetached,
  onEditorReady,
  onChange,
  onScroll,
  onBlur,
  onContextMenu,
  onKeyDown,
  onContainerKeyDown,
  bannerSlot,
  stateSlot,
  className,
  hostClassName,
  hostTestId = "wb-editor-surface",
}: CodeEditorSurfaceProps) {
  const rootElRef = useRef<HTMLDivElement | null>(null);
  const hostElRef = useRef<HTMLDivElement | null>(null);
  const [hostEl, setHostEl] = useState<HTMLDivElement | null>(null);
  const detectedNarrow = useViewportMode() === "phone";
  const [tokenTheme, setTokenTheme] = useState<EditorTheme>(() => buildWorkbenchEditorTheme(null));
  const [attachmentState] = useState(createAttachmentState);
  const handledRevealRef = useRef<number | null>(null);
  const appliedFocusSeqRef = useRef<number>(-1);

  const narrow = narrowProp ?? detectedNarrow;
  const theme = themeOverride ?? tokenTheme;
  const useDefaultHighlighting = highlighting === undefined;
  const highlightingService = highlighting === false ? null : (highlighting ?? null);

  const emitBeforeDetach = useEffectEvent(
    (current: EditorSessionAttachment, scroll: EditorScrollPosition) => {
      current.session.view.setScrollPosition(scroll);
      onBeforeDetach?.(current, scroll);
    },
  );
  const emitAttached = useEffectEvent((editor: Editor, current: EditorSessionAttachment) => {
    onAttached?.(editor, current);
  });
  const emitDetached = useEffectEvent((editor: Editor) => {
    onDetached?.(editor);
  });
  const emitEditorReady = useEffectEvent((editor: Editor | null) => {
    onEditorReady?.(editor);
  });
  const emitChange = useEffectEvent((state: EditorState, editor: Editor) => {
    onChange?.(state, editor);
  });
  const emitScroll = useEffectEvent((position: EditorScrollPosition) => {
    onScroll?.(position);
  });

  const boundExtraPlugins = useMemo(
    () => bindLspDocumentPaths(extraPlugins, attachmentState.resolvePath),
    [extraPlugins, attachmentState],
  );
  const plugins = useMemo(
    () =>
      createWorkbenchEditorPlugins({
        analysisAllowed,
        narrowViewport: narrow,
        useDefaultHighlighting,
        highlightingService,
        highlightingTheme,
        foldIcons,
        includeMergeConflict,
        extraPlugins: boundExtraPlugins,
      }),
    [
      analysisAllowed,
      narrow,
      useDefaultHighlighting,
      highlightingService,
      highlightingTheme,
      foldIcons,
      includeMergeConflict,
      boundExtraPlugins,
    ],
  );

  const resolvedTheme = useMemo(() => theme, [theme]);

  const controller = useEditor({
    theme: resolvedTheme,
    plugins,
    fontFamily,
    fontSize,
    lineHeight,
    gutterLeadingInset,
    scrollPastEnd,
    cursorLineHighlight,
    wordWrap,
    wordWrapBreak,
    editability: readOnly ? "readonly" : "editable",
    inputLabel,
    storeSync: "none",
    onChange(state) {
      const instance = controller.getEditor();
      if (instance) emitChange(state, instance);
    },
  });
  const { ref: editorMountRef } = controller;
  const editor = useEditorSelector(controller, selectEditorInstance);

  // Reactive workbench CSS token observation.
  useEffect(() => {
    if (!hostEl || themeOverride) return;
    let mounted = true;
    const syncTheme = (): void => {
      if (!mounted) return;
      setTokenTheme(buildWorkbenchEditorTheme(hostEl));
    };
    const stopTheme = observeWorkbenchTheme(hostEl, syncTheme, { themeVersion });
    queueMicrotask(syncTheme);
    return () => {
      mounted = false;
      stopTheme();
    };
  }, [hostEl, themeOverride, themeVersion]);

  // Remeasure once custom web fonts finish loading so glyph metrics match the rendered face.
  useEffect(() => {
    if (!editor || !fontFamily || typeof document.fonts?.ready?.then !== "function") return;
    let disposed = false;
    void document.fonts.ready.then(() => {
      if (!disposed) editor.setFontFamily(fontFamily);
    });
    return () => {
      disposed = true;
    };
  }, [editor, fontFamily]);

  // Layout cleanup runs before React detaches the host ref and disposes the Singapore editor.
  useLayoutEffect(() => {
    if (!editor) return;
    return () => {
      const current = attachmentState.get();
      if (!current) return;
      attachmentState.set(null);
      const scroll = editor.getScrollPosition();
      if (preserveBufferScroll) attachmentState.saveScroll(current, scroll);
      emitBeforeDetach(current, scroll);
      editor.detachSession();
      emitDetached(editor);
    };
  }, [editor, attachmentState, preserveBufferScroll]);

  useEffect(() => {
    emitEditorReady(editor);
    const scrollSub = editor?.onDidScroll((position) => {
      emitScroll(position);
    });
    return () => {
      scrollSub?.dispose();
      emitEditorReady(null);
    };
  }, [editor]);

  // Detach before paint so stale text and input cannot outlive the selected document.
  useLayoutEffect(() => {
    if (!editor) return;
    const current = attachmentState.get();

    if (!attachment) {
      if (!current) return;
      attachmentState.set(null);
      const scroll = editor.getScrollPosition();
      if (preserveBufferScroll) attachmentState.saveScroll(current, scroll);
      emitBeforeDetach(current, scroll);
      editor.detachSession();
      editor.clear();
      emitDetached(editor);
      return;
    }

    const sameSession =
      current?.session === attachment.session &&
      current.documentId === attachment.documentId &&
      current.path === attachment.path &&
      current.languageId === attachment.languageId;
    if (sameSession) return;

    const sameBufferSession = current?.session === attachment.session;
    const cachedScroll = preserveBufferScroll ? attachmentState.getScroll(attachment) : undefined;
    const scrollToRestore = sameBufferSession
      ? editor.getScrollPosition()
      : (attachment.scrollPosition ?? cachedScroll ?? attachment.session.view.getScrollPosition());
    if (current && !sameBufferSession) {
      const scroll = editor.getScrollPosition();
      if (preserveBufferScroll) attachmentState.saveScroll(current, scroll);
      emitBeforeDetach(current, scroll);
    }

    attachmentState.set(attachment);
    editor.attachSession(attachment.session, {
      documentId: attachment.documentId,
      languageId: attachment.languageId ?? null,
      scrollPosition: scrollToRestore,
    });
    applyClampedRestoredScroll(editor, scrollToRestore, hostElRef.current?.clientHeight ?? 0);
    emitAttached(editor, attachment);
  }, [editor, attachment, attachmentState, preserveBufferScroll]);

  // Apply reveal requests (jump to 1-based line/column and optional focus) strictly monotonically.
  useEffect(() => {
    const current = attachmentState.get();
    if (!editor || !reveal || !current) return;
    if (handledRevealRef.current !== null && reveal.seq <= handledRevealRef.current) return;
    handledRevealRef.current = reveal.seq;
    if (reveal.line !== undefined) {
      const offset = computeRevealOffset(current.session, reveal.line, reveal.column);
      editor.jumpTo(offset, undefined, "go-to-line");
    }
    if (reveal.focus) editor.focus();
  }, [editor, reveal, attachment, attachmentState]);

  // Apply immutable per-activation focus decision after session attachment settles.
  useEffect(() => {
    if (!active || !editor || !attachment || !focusDecision) return;
    if (appliedFocusSeqRef.current === focusSeq) return;
    appliedFocusSeqRef.current = focusSeq;
    if (focusDecision.shouldFocusEditor) {
      editor.focus();
    } else {
      dismissSoftKeyboardOnTouchActivation(focusDecision, rootElRef.current);
    }
  }, [active, editor, attachment, focusDecision, focusSeq]);

  const attachHostRef = (element: HTMLDivElement | null) => {
    hostElRef.current = element;
    setHostEl(element);
    return editorMountRef(element);
  };

  return (
    <div
      ref={rootElRef}
      tabIndex={-1}
      data-wb-editor=""
      data-document-id={documentIdAttr}
      data-language-id={languageIdAttr ?? "plain"}
      data-analysis-allowed={analysisAllowed ? "true" : "false"}
      data-readonly={readOnly ? "true" : "false"}
      data-status={status}
      className={cx("wb-editor-view", className)}
      onKeyDown={onContainerKeyDown}
    >
      {bannerSlot}
      {stateSlot}
      <div
        ref={attachHostRef}
        className={cx("wb-editor-surface", hostClassName)}
        data-testid={hostTestId}
        onBlur={onBlur}
        onContextMenu={onContextMenu}
        onKeyDown={onKeyDown}
      />
    </div>
  );
}

function SessionCodeEditor({
  session,
  reveal,
  onBeforeDetach,
  onAttached,
  onDetached,
  emptyState,
  includeMergeConflict = false,
  ...common
}: CodeEditorSessionProps) {
  return (
    <CodeEditorSurface
      {...common}
      includeMergeConflict={includeMergeConflict}
      attachment={session}
      documentIdAttr={session?.documentId ?? undefined}
      languageIdAttr={session?.languageId ?? null}
      analysisAllowed={true}
      status={session ? "ready" : "empty"}
      reveal={reveal}
      onBeforeDetach={onBeforeDetach}
      onAttached={onAttached}
      onDetached={onDetached}
      stateSlot={!session ? emptyState : null}
    />
  );
}

function AdapterCodeEditor({
  adapter,
  documentId,
  path,
  active = true,
  readOnly = false,
  focusDecision,
  focusSeq = 0,
  reveal,
  initialScrollPosition,
  includeMergeConflict = true,
  onBeforeDetach,
  onAttached,
  onDetached,
  onDirtyChange,
  onSave,
  onWriteConflict,
  onScrollChange,
  onCursorChange,
  onChange,
  ...common
}: CodeEditorAdapterProps) {
  const maxBytes = adapter.maxAnalysisBytes ?? DEFAULT_MAX_ANALYSIS_BYTES;
  const draft = useDraftViewSnapshot(adapter, documentId, maxBytes);
  const [loadState, setLoadState] = useState<{
    readonly documentId: DocumentId;
    readonly error: string | null;
  }>({ documentId, error: null });
  if (loadState.documentId !== documentId) {
    setLoadState({ documentId, error: null });
  }

  const conflict = draft?.conflict;
  const dirtyByDocRef = useRef<Map<DocumentId, boolean>>(new Map());
  const hasDraft = draft !== null;

  const emitDirty = useEffectEvent((id: DocumentId, nextDirty: boolean) => {
    if (dirtyByDocRef.current.get(id) === nextDirty) return;
    dirtyByDocRef.current.set(id, nextDirty);
    onDirtyChange?.(id, nextDirty);
  });
  const emitScroll = useEffectEvent((id: DocumentId, position: EditorScrollPosition) => {
    onScrollChange?.(id, position);
  });
  const emitCursor = useEffectEvent((cursor: { readonly row: number; readonly column: number }) => {
    onCursorChange?.(cursor);
  });

  // Load from adapter when no shared draft exists yet, cancelling stale loads on document switch.
  useEffect(() => {
    if (hasDraft) return;
    let cancelled = false;
    void loadDocumentDraft(adapter, documentId).catch((cause: unknown) => {
      if (cancelled) return;
      setLoadState({
        documentId,
        error: cause instanceof Error ? cause.message : "Failed to load document",
      });
    });

    return () => {
      cancelled = true;
    };
  }, [adapter, documentId, hasDraft]);

  // Synchronize dirty transitions across panes sharing this live EditorTextBuffer.
  const draftDirty = draft?.dirty;
  useEffect(() => {
    if (draftDirty === undefined) return;
    emitDirty(documentId, draftDirty);
  }, [documentId, draftDirty]);

  // Each mounted pane owns its own EditorViewSession over the shared EditorTextBuffer.
  const buffer = draft && draft.hasBuffer ? draft.buffer : null;
  const paneSession = useMemo<EditorBufferSession | null>(() => {
    if (!buffer) return null;
    return createEditorBufferSession(buffer, createEditorViewSession(buffer));
  }, [buffer]);

  const analysisAllowed = draft ? draft.analysisAllowed : true;
  const resolvedLanguageId = draft?.languageId || languageIdForPath(path ?? documentId);

  const attachment = useMemo<EditorSessionAttachment | null>(() => {
    if (!paneSession) return null;
    return {
      session: paneSession,
      documentId,
      path,
      languageId: analysisAllowed ? resolvedLanguageId : null,
      scrollPosition: initialScrollPosition,
    };
  }, [paneSession, path, documentId, analysisAllowed, resolvedLanguageId, initialScrollPosition]);

  const effectiveReadOnly = readOnly || Boolean(draft?.readOnly);
  const canKeepMine = !effectiveReadOnly && Boolean(draft?.hasBuffer);
  const resolvingCurrentConflict = Boolean(draft?.resolvingConflict);
  const missingWithoutDraft = Boolean(draft?.missing && !draft.hasBuffer);
  const missingWithDraft = Boolean(draft?.missing && draft.hasBuffer);
  let status: "loading" | "ready" | "missing" | "error" = "loading";
  if (missingWithoutDraft) {
    status = "missing";
  } else if (draft) {
    status = "ready";
  } else if (loadState.error !== null) {
    status = "error";
  }

  async function handleSave(): Promise<void> {
    if (effectiveReadOnly) return;
    const result = await persistDocumentDraft(adapter, documentId);
    if (result.status === "saved" && result.durable !== false) onSave?.(result.documentId ?? documentId);
    if (result.status === "conflict") onWriteConflict?.(documentId, result.outcome);
  }

  function handleContainerKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.defaultPrevented) return;
    const isMod = event.metaKey || event.ctrlKey;
    if (!isMod || event.key.toLowerCase() !== "s") return;
    event.preventDefault();
    void handleSave();
  }

  async function handleResolveConflict(choice: "keep-mine" | "take-theirs"): Promise<void> {
    if (!conflict || (choice === "keep-mine" && !canKeepMine)) return;
    const result = await resolveDocumentConflict(adapter, documentId, conflict, choice);
    if (result.status === "saved" && result.durable !== false) onSave?.(result.documentId ?? documentId);
    if (result.status === "conflict") onWriteConflict?.(documentId, result.outcome);
  }

  const bannerSlot = (
    <>
      {missingWithDraft && !conflict ? (
        <div
          className="wb-editor-banner wb-editor-missing-draft-bar"
          role="status"
          data-testid="wb-editor-missing-draft-bar"
        >
          <span>File removed from disk — save to recreate.</span>
          <div className="wb-editor-banner-actions">
            <button
              type="button"
              className="wb-button wb-button-primary"
              disabled={effectiveReadOnly}
              data-testid="wb-editor-missing-save"
              onClick={() => void handleSave()}
            >
              Save
            </button>
          </div>
        </div>
      ) : null}

      {conflict ? (
        <div
          className="wb-editor-banner wb-editor-conflict-bar"
          role="alert"
          data-testid="wb-editor-conflict-bar"
        >
          <span>External change detected on {conflict.path ?? path ?? documentId}.</span>
          <div className="wb-editor-banner-actions">
            <button
              type="button"
              className="wb-button"
              disabled={!canKeepMine || resolvingCurrentConflict}
              data-testid="wb-editor-conflict-keep"
              onClick={() => void handleResolveConflict("keep-mine")}
            >
              Keep mine
            </button>
            <button
              type="button"
              className="wb-button wb-button-primary"
              disabled={resolvingCurrentConflict}
              data-testid="wb-editor-conflict-theirs"
              onClick={() => void handleResolveConflict("take-theirs")}
            >
              Take theirs
            </button>
          </div>
        </div>
      ) : null}

      {draft?.error ? (
        <div className="wb-editor-banner" role="alert" data-testid="wb-editor-operation-error">
          <span>
            {draft.error.operation === "take-theirs" ? "Could not load the disk version." : "Could not save."}{" "}
            {draft.error.message}
          </span>
          {draft.error.operation === "save" && !conflict ? (
            <button
              type="button"
              className="wb-button"
              disabled={effectiveReadOnly}
              onClick={() => void handleSave()}
            >
              Retry save
            </button>
          ) : null}
        </div>
      ) : null}

      {draft && !draft.analysisAllowed ? (
        <div
          className="wb-editor-banner wb-editor-large-file"
          role="status"
          data-testid="wb-editor-large-file-notice"
        >
          Large file ({draft.largeFileMiB} MiB): syntax highlighting and diagnostics disabled for
          responsiveness.
        </div>
      ) : null}
    </>
  );

  let stateSlot: ReactNode = null;
  if (status === "missing") {
    stateSlot = (
      <div className="wb-editor-state" data-testid="wb-editor-missing">
        <strong>File not found</strong>
        <p>{path ?? documentId}</p>
      </div>
    );
  } else if (status === "error") {
    stateSlot = (
      <div className="wb-editor-state" role="alert" data-testid="wb-editor-error">
        <strong>Unable to open document</strong>
        <p>{loadState.error}</p>
      </div>
    );
  }

  return (
    <CodeEditorSurface
      {...common}
      includeMergeConflict={includeMergeConflict}
      attachment={attachment}
      documentIdAttr={documentId}
      languageIdAttr={resolvedLanguageId}
      analysisAllowed={analysisAllowed}
      status={status}
      active={active}
      readOnly={effectiveReadOnly || resolvingCurrentConflict || status !== "ready"}
      inputLabel={path ? `Editor: ${path}` : "Editor input"}
      focusDecision={focusDecision}
      focusSeq={focusSeq}
      reveal={reveal}
      preserveBufferScroll
      onBeforeDetach={onBeforeDetach}
      onAttached={onAttached}
      onDetached={onDetached}
      onChange={(state, editor) => {
        emitCursor(state.cursor);
        onChange?.(state, editor);
      }}
      onScroll={(position) => emitScroll(documentId, position)}
      onContainerKeyDown={handleContainerKeyDown}
      bannerSlot={bannerSlot}
      stateSlot={stateSlot}
    />
  );
}

function WorkspaceCodeEditor(props: CodeEditorAdapterProps) {
  const [workspace, setWorkspace] = useState({ adapter: props.adapter, generation: 0 });
  if (props.adapter !== workspace.adapter) {
    setWorkspace({ adapter: props.adapter, generation: workspace.generation + 1 });
  }
  return <AdapterCodeEditor key={workspace.generation} {...props} />;
}

/**
 * Unified React 19 Singapore code editor supporting both adapter-backed documents
 * (shared live `EditorTextBuffer` + per-pane `EditorViewSession`) and caller-owned live
 * `EditorBufferSession` attachments.
 */
export function CodeEditor(props: CodeEditorProps) {
  if (isAdapterProps(props)) {
    return <WorkspaceCodeEditor {...props} />;
  }
  return <SessionCodeEditor {...props} />;
}
