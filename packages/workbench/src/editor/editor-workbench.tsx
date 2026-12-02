import {
  useState,
  type FocusEventHandler,
  type KeyboardEventHandler,
  type MouseEventHandler,
  type ReactNode,
  type Ref,
} from "react";
import type {
  ActivationFocusDecision,
  DocumentId,
  EditorDocumentAdapter,
  EditorGroupAdapter,
  EditorGroupNode,
  EditorGroupTreeNode,
  GroupId,
  TabId,
} from "../core/index";
import { useSubscribable, useViewportMode } from "../core/react/index";
import type { ThemeVersionSource } from "../tokens/index";
import { cx } from "../ui/index";
import type {
  Editor,
  EditorOptions,
  EditorPlugin,
  EditorScrollPosition,
  EditorState,
} from "@singapore-editor/dom";
import type { FoldGutterIcon } from "@singapore-editor/gutters";
import type { HighlightingService, HighlightingThemeSource } from "@singapore-editor/highlighting";
import { CodeEditor, type EditorRevealTarget, type EditorSessionAttachment } from "./code-editor";
import { EditorTabBar, type EditorTabBarProps } from "./editor-tab-bar";
import { useOpenDocumentDrafts } from "./groups/use-open-drafts";

export interface EditorWorkbenchProps {
  readonly documents: EditorDocumentAdapter;
  readonly groups: EditorGroupAdapter;
  /** Optional explicit group ID to render; defaults to `groups.activeGroupId`. */
  readonly groupId?: GroupId;
  readonly active?: boolean;
  readonly readOnly?: boolean;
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
  readonly foldIcons?: {
    readonly expandedIcon?: FoldGutterIcon;
    readonly collapsedIcon?: FoldGutterIcon;
  };
  readonly includeMergeConflict?: boolean;
  readonly highlighting?: false | HighlightingService;
  readonly highlightingTheme?: HighlightingThemeSource;
  readonly extraPlugins?: readonly EditorPlugin[];
  readonly reveal?: EditorRevealTarget | null;
  readonly tabActions?: ReactNode;
  readonly headerSlot?: ReactNode;
  readonly overlay?: ReactNode;
  readonly tabBarLabel?: string;
  readonly tabBarClassName?: string;
  readonly tabBarTestId?: string;
  readonly tabStripRef?: Ref<HTMLDivElement>;
  readonly renderTabIcon?: EditorTabBarProps["renderIcon"];
  readonly tabTestId?: EditorTabBarProps["tabTestId"];
  readonly dirtyTestId?: EditorTabBarProps["dirtyTestId"];
  readonly onReorderTab?: EditorTabBarProps["onReorderTab"];
  readonly onTabContextMenu?: EditorTabBarProps["onTabContextMenu"];
  readonly emptyTitle?: string;
  readonly emptyDescription?: string;
  readonly emptyState?: ReactNode;
  readonly hostClassName?: string;
  readonly hostTestId?: string;
  readonly bodyRef?: Ref<HTMLDivElement>;
  readonly bodyClassName?: string;
  readonly onDirtyChange?: (documentId: DocumentId, dirty: boolean) => void;
  readonly onSave?: (documentId: DocumentId) => void;
  readonly onEditorReady?: (editor: Editor | null) => void;
  readonly onAttached?: (editor: Editor, attachment: EditorSessionAttachment) => void;
  readonly onDetached?: (editor: Editor) => void;
  readonly onBeforeDetach?: (
    attachment: EditorSessionAttachment,
    scrollPosition: EditorScrollPosition,
  ) => void;
  readonly onChange?: (state: EditorState, editor: Editor) => void;
  readonly onCursorChange?: (cursor: { readonly row: number; readonly column: number }) => void;
  readonly onScrollChange?: (documentId: DocumentId, position: EditorScrollPosition) => void;
  readonly onBlur?: FocusEventHandler<HTMLDivElement>;
  readonly onContextMenu?: MouseEventHandler<HTMLDivElement>;
  readonly onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  readonly className?: string;
}

function findGroupById(node: EditorGroupTreeNode, id: GroupId): EditorGroupNode | null {
  if (node.kind === "group") return node.id === id ? node : null;
  for (const child of node.children) {
    const found = findGroupById(child.node, id);
    if (found) return found;
  }
  return null;
}

function findFirstGroup(node: EditorGroupTreeNode): EditorGroupNode {
  if (node.kind === "group") return node;
  return findFirstGroup(node.children[0].node);
}

/**
 * Complete single-group editor workbench combining `EditorTabBar` and `CodeEditor` with
 * per-activation touch focus handoff and empty state.
 */
export function EditorWorkbench({
  documents,
  groups,
  groupId,
  active = true,
  readOnly = false,
  themeVersion,
  fontFamily,
  fontSize,
  lineHeight,
  gutterLeadingInset,
  scrollPastEnd,
  wordWrap,
  wordWrapBreak,
  cursorLineHighlight,
  narrowViewport,
  foldIcons,
  includeMergeConflict,
  highlighting,
  highlightingTheme,
  extraPlugins,
  reveal,
  tabActions,
  headerSlot,
  overlay,
  tabBarLabel,
  tabBarClassName,
  tabBarTestId,
  tabStripRef,
  renderTabIcon,
  tabTestId,
  dirtyTestId,
  onReorderTab,
  onTabContextMenu,
  emptyTitle = "No file open",
  emptyDescription = "Select a file from the explorer to start editing.",
  emptyState,
  hostClassName,
  hostTestId,
  bodyRef,
  bodyClassName,
  onDirtyChange,
  onSave,
  onEditorReady,
  onAttached,
  onDetached,
  onBeforeDetach,
  onChange,
  onCursorChange,
  onScrollChange,
  onBlur,
  onContextMenu,
  onKeyDown,
  className,
}: EditorWorkbenchProps) {
  const snapshot = useSubscribable(groups.groups);
  const detectedNarrow = useViewportMode() === "phone";
  const effectiveNarrow = narrowViewport ?? detectedNarrow;
  useOpenDocumentDrafts(documents, groups.groups);
  const targetId = groupId ?? snapshot.activeGroupId;
  const group = findGroupById(snapshot.root, targetId) ?? findFirstGroup(snapshot.root);
  const selectedTab = group.tabs.find((tab) => tab.id === group.selectedTabId) ?? group.tabs[0] ?? null;

  const [focusRequest, setFocusRequest] = useState<{
    readonly documents: EditorDocumentAdapter;
    readonly decision: ActivationFocusDecision | undefined;
    readonly seq: number;
  }>({ documents, decision: undefined, seq: 0 });
  if (focusRequest.documents !== documents) {
    setFocusRequest({ documents, decision: undefined, seq: 0 });
  }

  function handleSelectTab(targetGroupId: GroupId, tabId: TabId, focus: ActivationFocusDecision): void {
    const resolvedFocus =
      effectiveNarrow && focus.origin === "mouse"
        ? { shouldFocusEditor: false, origin: focus.origin }
        : focus;
    setFocusRequest((prev) => ({ documents, decision: resolvedFocus, seq: prev.seq + 1 }));
    groups.selectTab(targetGroupId, tabId, resolvedFocus);
  }

  return (
    <div
      data-wb-editor-workbench=""
      data-group-id={group.id}
      data-active-group={snapshot.activeGroupId === group.id ? "true" : "false"}
      className={cx("wb-editor-workbench", className)}
      onPointerDown={() => groups.setActiveGroup?.(group.id)}
    >
      <EditorTabBar
        groupId={group.id}
        tabs={group.tabs}
        selectedTabId={selectedTab?.id ?? null}
        label={tabBarLabel}
        stripRef={tabStripRef}
        className={tabBarClassName}
        testId={tabBarTestId}
        actions={tabActions}
        renderIcon={renderTabIcon}
        tabTestId={tabTestId}
        dirtyTestId={dirtyTestId}
        onSelectTab={handleSelectTab}
        onCloseTab={(gid, tid) => groups.closeTabs(gid, [tid])}
        onPinTab={(gid, tid) => groups.pinTab(gid, tid)}
        onReorderTab={onReorderTab}
        onTabContextMenu={onTabContextMenu}
      />

      {headerSlot}

      <div ref={bodyRef} className={cx("wb-editor-body", bodyClassName)}>
        {selectedTab ? (
          <CodeEditor
            adapter={documents}
            documentId={selectedTab.documentId}
            path={selectedTab.path}
            active={active}
            readOnly={readOnly || Boolean(selectedTab.readOnly)}
            focusDecision={focusRequest.decision}
            focusSeq={focusRequest.seq}
            reveal={reveal}
            themeVersion={themeVersion}
            fontFamily={fontFamily}
            fontSize={fontSize}
            lineHeight={lineHeight}
            gutterLeadingInset={gutterLeadingInset}
            scrollPastEnd={scrollPastEnd}
            wordWrap={wordWrap}
            wordWrapBreak={wordWrapBreak}
            cursorLineHighlight={cursorLineHighlight}
            narrowViewport={narrowViewport}
            foldIcons={foldIcons}
            includeMergeConflict={includeMergeConflict}
            highlighting={highlighting}
            highlightingTheme={highlightingTheme}
            extraPlugins={extraPlugins}
            hostClassName={hostClassName}
            hostTestId={hostTestId}
            onDirtyChange={onDirtyChange}
            onSave={onSave}
            onEditorReady={onEditorReady}
            onAttached={onAttached}
            onDetached={onDetached}
            onBeforeDetach={onBeforeDetach}
            onChange={onChange}
            onCursorChange={onCursorChange}
            onScrollChange={onScrollChange}
            onBlur={onBlur}
            onContextMenu={onContextMenu}
            onKeyDown={onKeyDown}
          />
        ) : (
          (emptyState ?? (
            <div className="wb-editor-state" data-testid="wb-editor-empty">
              <strong>{emptyTitle}</strong>
              <p>{emptyDescription}</p>
            </div>
          ))
        )}
        {overlay}
      </div>
    </div>
  );
}
