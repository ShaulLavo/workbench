import {
  useEffect,
  useEffectEvent,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type Ref,
} from "react";
import { observeWorkbenchTheme, type ThemeVersionSource } from "../../tokens/index";
import { cx } from "../../ui/index";
import type { Editor } from "@singapore-editor/core/editor";
import type { EditorPlugin } from "@singapore-editor/core/extensions";
import type { EditorTheme } from "@singapore-editor/core/rendering";
import {
  createHighlightingPlugin,
  type HighlightingService,
  type HighlightingThemeSource,
} from "@singapore-editor/highlighting";
import { createMarkdownAuthoringPlugin } from "@singapore-editor/markdown";
import { useEditor, useEditorSelector, type ReactEditorStoreSnapshot } from "@singapore-editor/react";
import { buildWorkbenchEditorTheme } from "../utils/theme";
import {
  findMentionRanges,
  findTriggerAtCursor,
  formatMentionToken,
  type ComposerMentionItem,
  type ComposerSlashCommand,
  type ComposerTriggerMatch,
} from "./mentions";
import {
  createComposerProjectionState,
  createMarkdownProjectionPlugin,
  isComposerEditorKeyTarget,
} from "./projection";

/**
 * Presentation mode for `MarkdownComposer`, matching Singapore's Markdown projection contract:
 * - `"source"`: shows raw Markdown and raw `@path` mentions as typed.
 * - `"reveal"` (default): renders Markdown formatting and atomic `@file` chips, revealing Markdown
 *   markup near the selection while editing.
 * - `"visual"`: keeps Markdown formatting applied as the selection moves (`reveal: "never"`).
 * All three modes edit the same underlying Markdown source buffer directly in Singapore.
 */
export type ComposerPresentationMode = "source" | "reveal" | "visual";

export interface MarkdownComposerSubmitPayload {
  readonly text: string;
  readonly mentions: readonly string[];
}

export interface MarkdownComposerHandle {
  focus(): void;
  clear(): void;
  getText(): string;
  setText(text: string): void;
  insertMention(filePath: string): void;
}

export interface MarkdownComposerProps {
  readonly ref?: Ref<MarkdownComposerHandle>;
  readonly defaultValue?: string;
  readonly placeholder?: string;
  readonly ariaLabel?: string;
  readonly disabled?: boolean;
  readonly maxHeightPx?: number;
  readonly presentation?: ComposerPresentationMode;
  readonly themeVersion?: ThemeVersionSource;
  /** Optional shared Singapore highlighting service so callers can reuse one Tree-sitter worker. */
  readonly highlightingService?: HighlightingService | null;
  readonly highlightingTheme?: HighlightingThemeSource;
  /**
   * Optional workspace file list for `@file` mention chips and popup suggestions.
   * When omitted (`undefined`), heuristic path matching is used; when provided as an array
   * (including `[]`), only listed paths render as mention chips.
   */
  readonly mentionItems?: readonly ComposerMentionItem[];
  readonly slashCommands?: readonly ComposerSlashCommand[];
  readonly promptHistory?: readonly string[];
  readonly onChange?: (text: string) => void;
  readonly onSubmit?: (payload: MarkdownComposerSubmitPayload) => void;
  readonly onSelectCommand?: (command: ComposerSlashCommand) => void;
  readonly onPasteFiles?: (files: readonly File[]) => void;
  readonly onDropPaths?: (paths: readonly string[]) => void;
  readonly className?: string;
}

const COMPOSER_SURROUND_PAIRS = [
  { open: "`", close: "`" },
  { open: "*", close: "*" },
  { open: "_", close: "_" },
  { open: "[", close: "]" },
  { open: "(", close: ")" },
] as const;

const EMPTY_MENTION_ITEMS: readonly ComposerMentionItem[] = [];
const EMPTY_SLASH_COMMANDS: readonly ComposerSlashCommand[] = [];
const EMPTY_HISTORY: readonly string[] = [];
const MARKDOWN_SET_TEXT_OPTIONS = { languageId: "markdown" } as const;

const selectEditorInstance = (snapshot: ReactEditorStoreSnapshot): Editor | null => snapshot.editor;

function areTriggersEqual(left: ComposerTriggerMatch | null, right: ComposerTriggerMatch | null): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.kind === right.kind &&
    left.start === right.start &&
    left.end === right.end &&
    left.query === right.query
  );
}

function areKnownPathsEqual(
  left: ReadonlySet<string> | undefined,
  right: ReadonlySet<string> | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (left.size !== right.size) return false;
  for (const item of left) {
    if (!right.has(item)) return false;
  }
  return true;
}

function parseDroppedPaths(dataTransfer: DataTransfer): readonly string[] {
  const custom = dataTransfer.getData("application/x-workbench-paths");
  if (custom) {
    try {
      const parsed = JSON.parse(custom) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
      }
    } catch {
      // Fall through to plain text parsing below.
    }
  }
  const plain = dataTransfer.getData("text/plain").trim();
  if (!plain) return [];
  if (plain.includes("/") || /^[^/\s]+\.[A-Za-z][A-Za-z0-9_-]{0,9}$/.test(plain)) {
    return [plain];
  }
  return [];
}

/**
 * Singapore-powered Markdown prompt composer with native atomic `@file` mention chips
 * (`reveal: "never"`, `atomic: true`), `/` slash command popup, paste/drop routing, auto-grow
 * height cap, placeholder, IME-safe Enter submit, prompt history, and configurable `aria-label`.
 */
export function MarkdownComposer({
  ref,
  defaultValue = "",
  placeholder = "Ask anything… Type @ for files or / for commands",
  ariaLabel = "Message",
  disabled = false,
  maxHeightPx = 180,
  presentation = "reveal",
  themeVersion,
  highlightingService,
  highlightingTheme,
  mentionItems,
  slashCommands = EMPTY_SLASH_COMMANDS,
  promptHistory = EMPTY_HISTORY,
  onChange,
  onSubmit,
  onSelectCommand,
  onPasteFiles,
  onDropPaths,
  className,
}: MarkdownComposerProps) {
  const instanceId = useId();
  const [hostEl, setHostEl] = useState<HTMLDivElement | null>(null);
  const [theme, setTheme] = useState<EditorTheme>(() => buildWorkbenchEditorTheme(null));
  const [isEmpty, setIsEmpty] = useState(defaultValue.length === 0);
  const [trigger, setTrigger] = useState<ComposerTriggerMatch | null>(null);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [dragOver, setDragOver] = useState(false);

  const surfaceElRef = useRef<HTMLDivElement | null>(null);
  const popupListRef = useRef<HTMLDivElement | null>(null);
  const activeTriggerRef = useRef<ComposerTriggerMatch | null>(null);
  const lastObservedSnapshotRef = useRef<unknown>(undefined);
  const dismissedTriggerRef = useRef<{
    readonly snapshot: unknown;
    readonly row: number;
    readonly column: number;
  } | null>(null);
  const historyIndexRef = useRef(-1);
  const draftBeforeHistoryRef = useRef("");
  const hasOnChangeRef = useRef(onChange !== undefined);
  const [projectionState] = useState(createComposerProjectionState);

  const mentionList = mentionItems ?? EMPTY_MENTION_ITEMS;
  const candidateKnownPaths = useMemo<ReadonlySet<string> | undefined>(
    () => (mentionItems === undefined ? undefined : new Set(mentionItems.map((item) => item.path))),
    [mentionItems],
  );

  // Stabilize knownPaths by set equality and advance a monotonic version only on effective changes.
  const [knownPathsState, setKnownPathsState] = useState<{
    readonly paths: ReadonlySet<string> | undefined;
    readonly version: number;
  }>(() => ({ paths: candidateKnownPaths, version: 0 }));

  if (!areKnownPathsEqual(knownPathsState.paths, candidateKnownPaths)) {
    setKnownPathsState({
      paths: candidateKnownPaths,
      version: knownPathsState.version + 1,
    });
  }

  const knownPaths = knownPathsState.paths;
  const knownPathsVersion = knownPathsState.version;

  useLayoutEffect(() => {
    projectionState.syncKnownPaths(knownPaths, knownPathsVersion);
  }, [knownPaths, knownPathsVersion, projectionState]);

  const emitChange = useEffectEvent((text: string) => {
    onChange?.(text);
  });

  useEffect(() => {
    hasOnChangeRef.current = onChange !== undefined;
  }, [onChange]);

  useEffect(() => {
    if (!hostEl) return;
    const sync = (): void => setTheme(buildWorkbenchEditorTheme(hostEl));
    sync();
    return observeWorkbenchTheme(hostEl, sync, { themeVersion });
  }, [hostEl, themeVersion]);

  const syntaxPlugin = useMemo<EditorPlugin>(
    () =>
      createHighlightingPlugin({
        name: "workbench.composer.syntax",
        service: highlightingService ?? undefined,
        theme: highlightingTheme,
      }),
    [highlightingService, highlightingTheme],
  );
  const authoringPlugin = useMemo<EditorPlugin>(() => createMarkdownAuthoringPlugin(), []);
  const projectionPlugin = useMemo<EditorPlugin | null>(
    () => (presentation === "source" ? null : createMarkdownProjectionPlugin(presentation, projectionState)),
    [presentation, projectionState],
  );
  const plugins = useMemo<readonly EditorPlugin[]>(
    () =>
      projectionPlugin ? [syntaxPlugin, authoringPlugin, projectionPlugin] : [syntaxPlugin, authoringPlugin],
    [syntaxPlugin, authoringPlugin, projectionPlugin],
  );

  const documentSpec = useMemo(
    () => ({
      documentId: `wb-markdown-composer-${instanceId}`,
      defaultText: defaultValue,
      languageId: "markdown" as const,
    }),
    [defaultValue, instanceId],
  );

  const controller = useEditor({
    document: documentSpec,
    editability: disabled ? "readonly" : "editable",
    theme,
    plugins,
    height: "content",
    maxHeight: maxHeightPx,
    scrollPastEnd: false,
    cursorLineHighlight: {
      rowBackground: false,
      gutterBackground: false,
      gutterNumber: false,
    },
    wordWrap: true,
    wordWrapBreak: "word",
    inputKind: "prose",
    inputLabel: ariaLabel,
    tabMovesFocus: true,
    autoClosingPairs: [],
    surroundingPairs: COMPOSER_SURROUND_PAIRS,
    fontSize: 13,
    lineHeight: 20,
    onChange(state) {
      const snap = controller.getTextSnapshot();
      if (snap !== lastObservedSnapshotRef.current) {
        lastObservedSnapshotRef.current = snap;
        setIsEmpty(!snap || snap.length === 0);
        if (hasOnChangeRef.current) {
          emitChange(controller.materializeFullText());
        }
      }
      if (!snap || state.cursor.row < 0 || state.cursor.row >= snap.lineCount) {
        dismissedTriggerRef.current = null;
        if (activeTriggerRef.current !== null) {
          activeTriggerRef.current = null;
          setTrigger(null);
          setHighlightedIndex(0);
        }
        return;
      }
      const dismissed = dismissedTriggerRef.current;
      if (
        dismissed &&
        dismissed.snapshot === snap &&
        dismissed.row === state.cursor.row &&
        dismissed.column === state.cursor.column
      ) {
        return;
      }
      dismissedTriggerRef.current = null;
      const line = snap.lineRange(state.cursor.row);
      const lineText = snap.readRange(line.start, line.end);
      const lineTrigger = findTriggerAtCursor(lineText, state.cursor.column);
      const nextTrigger = lineTrigger
        ? {
            ...lineTrigger,
            start: line.start + lineTrigger.start,
            end: line.start + lineTrigger.end,
          }
        : null;
      if (areTriggersEqual(activeTriggerRef.current, nextTrigger)) return;
      activeTriggerRef.current = nextTrigger;
      setTrigger(nextTrigger);
      setHighlightedIndex(0);
    },
  });

  const { ref: editorMountRef, commands } = controller;
  const editor = useEditorSelector(controller, selectEditorInstance);

  useLayoutEffect(() => {
    if (lastObservedSnapshotRef.current !== undefined) return;
    const initialSnap = controller.getTextSnapshot();
    if (initialSnap !== null) lastObservedSnapshotRef.current = initialSnap;
  }, [controller, editor]);

  const renderMentionChips = presentation !== "source";

  // Single registration owner for mention chips, guarded by set-equal knownPathsVersion + O(1) snapshot cache.
  // Disabled in "source" mode so raw Markdown and raw @path text are shown verbatim.
  useEffect(() => {
    if (!editor || !renderMentionChips) return;
    editor.setInlineReplacementProvider(({ textSnapshot }) => projectionState.getMentionSpecs(textSnapshot), {
      trigger: "edit",
    });
    return () => {
      editor.setInlineReplacementProvider(null);
    };
  }, [editor, knownPathsVersion, projectionState, renderMentionChips]);

  const filteredMentions = useMemo(() => {
    if (trigger?.kind !== "mention") return [];
    const q = trigger.query.toLowerCase();
    return mentionList
      .filter((item) => item.path.toLowerCase().includes(q) || (item.label ?? "").toLowerCase().includes(q))
      .slice(0, 8);
  }, [mentionList, trigger]);

  const filteredCommands = useMemo(() => {
    if (trigger?.kind !== "slash") return [];
    const q = trigger.query.toLowerCase();
    return slashCommands
      .filter(
        (cmd) => cmd.name.toLowerCase().includes(q) || (cmd.description ?? "").toLowerCase().includes(q),
      )
      .slice(0, 8);
  }, [slashCommands, trigger]);

  let activeItemsCount = 0;
  if (trigger?.kind === "mention") {
    activeItemsCount = filteredMentions.length;
  } else if (trigger?.kind === "slash") {
    activeItemsCount = filteredCommands.length;
  }
  const popupOpen = trigger !== null && activeItemsCount > 0;
  const safeHighlight = activeItemsCount > 0 ? Math.min(highlightedIndex, activeItemsCount - 1) : 0;

  function applyMentionInsert(
    filePath: string,
    replaceRange?: { readonly start: number; readonly end: number },
  ): void {
    const token = formatMentionToken(filePath);
    if (!token) return;
    if (replaceRange) {
      const insertion = `${token} `;
      commands.edit(
        { from: replaceRange.start, to: replaceRange.end, text: insertion },
        { selection: { anchor: replaceRange.start + insertion.length } },
      );
    } else {
      const snap = controller.getTextSnapshot();
      const length = snap?.length ?? 0;
      const lastChar = length > 0 && snap ? snap.readRange(length - 1, length) : "";
      const prefix = length > 0 && !/\s$/.test(lastChar) ? " " : "";
      const insertion = `${prefix}${token} `;
      commands.edit(
        { from: length, to: length, text: insertion },
        { selection: { anchor: length + insertion.length } },
      );
    }
    dismissedTriggerRef.current = null;
    activeTriggerRef.current = null;
    setIsEmpty(false);
    setTrigger(null);
    commands.focus();
  }

  function dismissTriggerAtCurrentPosition(): void {
    const snap = controller.getTextSnapshot();
    const state = controller.getState();
    dismissedTriggerRef.current =
      snap && state ? { snapshot: snap, row: state.cursor.row, column: state.cursor.column } : null;
    activeTriggerRef.current = null;
    setTrigger(null);
  }

  function applySlashCommand(command: ComposerSlashCommand): void {
    if (trigger) {
      const replacement = command.insertText ?? "";
      commands.edit(
        { from: trigger.start, to: trigger.end, text: replacement },
        { selection: { anchor: trigger.start + replacement.length } },
      );
    }
    dismissTriggerAtCurrentPosition();
    onSelectCommand?.(command);
    commands.focus();
  }

  function submitCurrentPrompt(): void {
    if (disabled) return;
    const current = controller.materializeFullText();
    const trimmed = current.trim();
    if (!trimmed) return;
    const mentions = findMentionRanges(trimmed, knownPaths).map((m) => m.path);
    onSubmit?.({ text: trimmed, mentions });
    commands.setText("", MARKDOWN_SET_TEXT_OPTIONS);
    dismissedTriggerRef.current = null;
    activeTriggerRef.current = null;
    setIsEmpty(true);
    setTrigger(null);
    historyIndexRef.current = -1;
    draftBeforeHistoryRef.current = "";
  }

  const insertMentionAction = useEffectEvent((filePath: string) => {
    applyMentionInsert(filePath);
  });

  useImperativeHandle(
    ref,
    () => ({
      focus: () => commands.focus(),
      clear: () => {
        commands.setText("", MARKDOWN_SET_TEXT_OPTIONS);
        dismissedTriggerRef.current = null;
        activeTriggerRef.current = null;
        setIsEmpty(true);
        setTrigger(null);
      },
      getText: () => controller.materializeFullText(),
      setText: (next: string) => {
        commands.setText(next, MARKDOWN_SET_TEXT_OPTIONS);
        dismissedTriggerRef.current = null;
        activeTriggerRef.current = null;
        setIsEmpty(next.length === 0);
      },
      insertMention: (filePath: string) => insertMentionAction(filePath),
    }),
    [commands, controller],
  );

  function movePopupHighlight(delta: 1 | -1): void {
    const listEl = popupListRef.current;
    const activeEl = listEl?.ownerDocument?.activeElement ?? null;
    const options =
      listEl && activeEl && listEl.contains(activeEl)
        ? Array.from(listEl.querySelectorAll<HTMLButtonElement>('[role="option"]'))
        : null;
    const focusedIndex = options ? options.indexOf(activeEl as HTMLButtonElement) : -1;
    const baseIndex = focusedIndex >= 0 ? focusedIndex : safeHighlight;
    const nextIndex = (baseIndex + delta + activeItemsCount) % activeItemsCount;
    setHighlightedIndex(nextIndex);
    options?.[nextIndex]?.focus();
  }

  function handlePopupNavigationKeyDown(event: KeyboardEvent<HTMLDivElement>): boolean {
    if (!popupOpen) return false;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      dismissTriggerAtCurrentPosition();
      commands.focus();
      return true;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      movePopupHighlight(1);
      return true;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      movePopupHighlight(-1);
      return true;
    }
    return false;
  }

  function handlePopupAcceptKeyDown(event: KeyboardEvent<HTMLDivElement>): boolean {
    if (!popupOpen) return false;
    if (event.key !== "Enter" && event.key !== "Tab") return false;
    event.preventDefault();
    event.stopPropagation();
    if (trigger?.kind === "mention") {
      const chosen = filteredMentions[safeHighlight];
      if (chosen) applyMentionInsert(chosen.path, { start: trigger.start, end: trigger.end });
    } else if (trigger?.kind === "slash") {
      const chosen = filteredCommands[safeHighlight];
      if (chosen) applySlashCommand(chosen);
    }
    return true;
  }

  function handleHistoryKeyDown(event: KeyboardEvent<HTMLDivElement>): boolean {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return false;
    if (promptHistory.length === 0) return false;
    const snap = controller.getTextSnapshot();
    const empty = !snap || snap.length === 0;
    const state = controller.getState();

    if (event.key === "ArrowUp" && (empty || (state?.cursor.row === 0 && state.cursor.column === 0))) {
      event.preventDefault();
      if (historyIndexRef.current === -1) {
        draftBeforeHistoryRef.current = empty ? "" : controller.materializeFullText();
        historyIndexRef.current = promptHistory.length - 1;
      } else if (historyIndexRef.current > 0) {
        historyIndexRef.current -= 1;
      }
      const next = promptHistory[historyIndexRef.current] ?? "";
      commands.setText(next, MARKDOWN_SET_TEXT_OPTIONS);
      commands.setSelection(next.length);
      setIsEmpty(next.length === 0);
      return true;
    }

    if (event.key === "ArrowDown" && historyIndexRef.current >= 0) {
      event.preventDefault();
      if (historyIndexRef.current < promptHistory.length - 1) {
        historyIndexRef.current += 1;
        const next = promptHistory[historyIndexRef.current] ?? "";
        commands.setText(next, MARKDOWN_SET_TEXT_OPTIONS);
        commands.setSelection(next.length);
        setIsEmpty(next.length === 0);
      } else {
        historyIndexRef.current = -1;
        const draft = draftBeforeHistoryRef.current;
        commands.setText(draft, MARKDOWN_SET_TEXT_OPTIONS);
        commands.setSelection(draft.length);
        setIsEmpty(draft.length === 0);
      }
      return true;
    }
    return false;
  }

  function handleKeyDownCapture(event: KeyboardEvent<HTMLDivElement>): void {
    // IME composition guard: never submit or intercept popup keys while composing.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (handlePopupNavigationKeyDown(event)) return;
    if (!isComposerEditorKeyTarget(event.target, surfaceElRef.current)) return;
    if (handlePopupAcceptKeyDown(event)) return;
    if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      event.stopPropagation();
      submitCurrentPrompt();
      return;
    }
    handleHistoryKeyDown(event);
  }

  function handlePasteCapture(event: ClipboardEvent<HTMLDivElement>): void {
    const files = Array.from(event.clipboardData?.files ?? []);
    if (files.length === 0 || !onPasteFiles) return;
    event.preventDefault();
    onPasteFiles(files);
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    setDragOver(true);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    setDragOver(false);
    const paths = parseDroppedPaths(event.dataTransfer);
    if (paths.length === 0) return;
    for (const filePath of paths) {
      applyMentionInsert(filePath);
    }
    onDropPaths?.(paths);
  }

  return (
    <div
      ref={setHostEl}
      data-wb-composer=""
      data-presentation={presentation}
      data-drag-over={dragOver ? "true" : undefined}
      data-testid="wb-markdown-composer"
      className={cx("wb-composer", className)}
      onKeyDownCapture={handleKeyDownCapture}
      onPasteCapture={handlePasteCapture}
      onDragOver={handleDragOver}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
    >
      {popupOpen ? (
        <div
          ref={popupListRef}
          role="listbox"
          aria-label={trigger.kind === "mention" ? "Mention files" : "Slash commands"}
          data-testid={trigger.kind === "mention" ? "wb-composer-mention-menu" : "wb-composer-slash-menu"}
          className="wb-composer-popup"
        >
          {trigger.kind === "mention"
            ? filteredMentions.map((item, idx) => (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={idx === safeHighlight}
                  data-highlighted={idx === safeHighlight ? "true" : undefined}
                  data-testid={`wb-composer-mention-option-${item.id}`}
                  className="wb-composer-popup-item"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => applyMentionInsert(item.path, { start: trigger.start, end: trigger.end })}
                >
                  <span className="wb-composer-popup-title">{item.label ?? item.path}</span>
                  <span className="wb-composer-popup-detail">{item.detail ?? item.path}</span>
                </button>
              ))
            : filteredCommands.map((cmd, idx) => (
                <button
                  key={cmd.id}
                  type="button"
                  role="option"
                  aria-selected={idx === safeHighlight}
                  data-highlighted={idx === safeHighlight ? "true" : undefined}
                  data-testid={`wb-composer-slash-option-${cmd.id}`}
                  className="wb-composer-popup-item"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => applySlashCommand(cmd)}
                >
                  <span className="wb-composer-popup-title">/{cmd.name}</span>
                  {cmd.description ? (
                    <span className="wb-composer-popup-detail">{cmd.description}</span>
                  ) : null}
                </button>
              ))}
        </div>
      ) : null}

      <div ref={surfaceElRef} className="wb-composer-editor-wrap" style={{ maxHeight: `${maxHeightPx}px` }}>
        <div ref={editorMountRef} className="wb-composer-surface" data-testid="wb-composer-surface" />
        {isEmpty ? (
          <div className="wb-composer-placeholder" aria-hidden="true" data-testid="wb-composer-placeholder">
            {placeholder}
          </div>
        ) : null}
      </div>
    </div>
  );
}
