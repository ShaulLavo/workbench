import { useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from 'react'
import {
  DndContext,
  PointerSensor,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from '@dnd-kit/core'
import { horizontalListSortingStrategy, SortableContext, useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import {
  dismissSoftKeyboardOnTouchActivation,
  resolveActivationFocus,
  type ActivationFocusDecision,
  type EditorDocumentAdapter,
  type EditorGroupAdapter,
  type EditorGroupNode,
  type EditorGroupTreeNode,
  type EditorTabDescriptor,
  type GroupId,
  type TabId,
  type TabPlacement,
} from '../../core/index'
import { useSubscribable } from '../../core/react/index'
import { FileTypeIcon } from '../../icons/react'
import type { ThemeVersionSource } from '../../tokens/index'
import { PanelGroup } from '../../ui/components/split-panels'
import { BarTab, BarTabStrip, cx } from '../../ui/index'
import type { EditorPlugin } from '@singapore-editor/dom'
import type { HighlightingService, HighlightingThemeSource } from '@singapore-editor/highlighting'
import { CodeEditor } from '../code-editor'
import { useTabKeyboard } from '../use-tab-keyboard'
import {
  DropKind,
  tabDragAnnouncements,
  tabDragMode,
  tabDragPlacement,
  type SplitEdge,
  type TabDropTarget,
} from './tab-drag'
import { useDocumentFocusRequest, useOpenDocumentDrafts } from './use-open-drafts'

export interface EditorGroupLayoutProps {
  readonly documents: EditorDocumentAdapter
  readonly groups: EditorGroupAdapter
  readonly themeVersion?: ThemeVersionSource
  readonly fontSize?: number
  readonly lineHeight?: number
  readonly wordWrap?: boolean
  readonly highlighting?: false | HighlightingService
  readonly highlightingTheme?: HighlightingThemeSource
  readonly extraPlugins?: readonly EditorPlugin[]
  readonly bindSaveShortcut?: boolean
  readonly renderTabActions?: (group: EditorGroupNode) => ReactNode
  readonly renderGroupOverlay?: (group: EditorGroupNode) => ReactNode
  readonly onDirtyChange?: (documentId: string, dirty: boolean) => void
  readonly onSave?: (documentId: string) => void
  readonly className?: string
}

class NonTouchPointerSensor extends PointerSensor {
  static override activators = [
    {
      eventName: 'onPointerDown' as const,
      handler({ nativeEvent }: { nativeEvent: PointerEvent }) {
        // Ignore touch pointers so horizontal swipe scrolls the tab strip cleanly.
        if (nativeEvent.pointerType === 'touch') return false
        if (nativeEvent.button !== 0) return false
        return true
      },
    },
  ]
}

interface SortableTabProps {
  readonly groupId: GroupId
  readonly tab: EditorTabDescriptor
  readonly active: boolean
  readonly tabRef: Ref<HTMLDivElement>
  readonly onSelect: (
    tab: EditorTabDescriptor,
    focus: ActivationFocusDecision,
    target: HTMLElement,
  ) => void
  readonly onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void
  readonly onClose: (tabId: TabId) => void
  readonly onPin: (tabId: TabId) => void
}

function SortableEditorTab({
  groupId,
  tab,
  active,
  tabRef,
  onSelect,
  onKeyDown,
  onClose,
  onPin,
}: SortableTabProps) {
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: `tab:${groupId}:${tab.id}`,
    data: { kind: DropKind.Tab, groupId, tabId: tab.id } satisfies TabDropTarget,
  })

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.55 : undefined,
  }

  return (
    // Dragging is pointer only. Sortable's attributes would make this wrapper a second Tab stop.
    <div ref={setNodeRef} style={style} {...listeners} className='wb-editor-sortable-tab'>
      <BarTab
        tabRef={tabRef}
        active={active}
        label={tab.label}
        title={tab.title}
        preview={tab.preview}
        dirty={tab.dirty}
        data-testid={`wb-editor-tab-${tab.id}`}
        icon={<FileTypeIcon entry={{ name: tab.path ?? tab.label, type: 'file' }} />}
        onActivate={(focus, event) => {
          const resolved = focus ?? resolveActivationFocus(event, 'auto')
          onSelect(tab, resolved, event.currentTarget)
        }}
        onDoubleClickLabel={tab.preview ? () => onPin(tab.id) : undefined}
        onTabKeyDown={onKeyDown}
        onClose={() => onClose(tab.id)}
        onMouseDown={(event) => {
          if (event.button === 1) {
            event.preventDefault()
            onClose(tab.id)
          }
        }}
      />
    </div>
  )
}

function GroupEdgeDropTarget({
  groupId,
  edge,
}: {
  readonly groupId: GroupId
  readonly edge: SplitEdge
}) {
  const { setNodeRef, isOver } = useDroppable({
    id: `edge:${groupId}:${edge}`,
    data: { kind: DropKind.Edge, groupId, edge } satisfies TabDropTarget,
  })
  return (
    <div
      ref={setNodeRef}
      data-wb-drop-edge={edge}
      data-over={isOver ? 'true' : undefined}
      data-testid={`wb-group-edge-${groupId}-${edge}`}
      className={cx('wb-group-edge-zone', `wb-group-edge-${edge}`)}
    />
  )
}

interface LeafGroupProps extends Omit<EditorGroupLayoutProps, 'className'> {
  readonly group: EditorGroupNode
  readonly activeGroupId: GroupId
  readonly isDraggingTab: boolean
}

function EditorGroupPane({
  group,
  activeGroupId,
  isDraggingTab,
  documents,
  groups,
  themeVersion,
  fontSize,
  lineHeight,
  wordWrap,
  highlighting,
  highlightingTheme,
  extraPlugins,
  bindSaveShortcut,
  renderTabActions,
  renderGroupOverlay,
  onDirtyChange,
  onSave,
}: LeafGroupProps) {
  const { setNodeRef: setGroupDropRef, isOver: isOverGroup } = useDroppable({
    id: `group:${group.id}`,
    data: { kind: DropKind.Group, groupId: group.id } satisfies TabDropTarget,
  })
  const [focusRequest, setFocusRequest] = useDocumentFocusRequest(documents)
  const tabNodesRef = useRef<Map<TabId, HTMLDivElement>>(new Map())
  const closeTab = (groupId: GroupId, tabId: TabId) => groups.closeTabs(groupId, [tabId])
  const handleTabKeyDown = useTabKeyboard(group.id, group.tabs, tabNodesRef, closeTab)

  const selectedTab = group.tabs.find((t) => t.id === group.selectedTabId) ?? group.tabs[0] ?? null
  const sortableIds = group.tabs.map((tab) => `tab:${group.id}:${tab.id}`)
  const isActiveGroup = group.id === activeGroupId

  return (
    <div
      ref={setGroupDropRef}
      data-wb-editor-group={group.id}
      data-active-group={isActiveGroup ? 'true' : 'false'}
      data-drop-over={isOverGroup ? 'true' : undefined}
      data-testid={`wb-editor-group-${group.id}`}
      className='wb-editor-group'
      onPointerDown={() => groups.setActiveGroup?.(group.id)}
    >
      <SortableContext items={sortableIds} strategy={horizontalListSortingStrategy}>
        <BarTabStrip label={`Editors in ${group.id}`} actions={renderTabActions?.(group)}>
          {group.tabs.map((tab, index) => (
            <SortableEditorTab
              key={tab.id}
              groupId={group.id}
              tab={tab}
              active={tab.id === selectedTab?.id}
              tabRef={(node) => {
                if (node) tabNodesRef.current.set(tab.id, node)
                else tabNodesRef.current.delete(tab.id)
              }}
              onSelect={(item, decision, target) => {
                if (!decision.shouldFocusEditor) {
                  dismissSoftKeyboardOnTouchActivation(decision, target)
                }
                setFocusRequest((prev) => ({ documents, decision, seq: prev.seq + 1 }))
                groups.selectTab(group.id, item.id, decision)
              }}
              onKeyDown={(event) => handleTabKeyDown(index, event)}
              onClose={(tabId) => closeTab(group.id, tabId)}
              onPin={(tabId) => groups.pinTab(group.id, tabId)}
            />
          ))}
        </BarTabStrip>
      </SortableContext>

      <div className='wb-editor-body'>
        {selectedTab ? (
          <CodeEditor
            adapter={documents}
            documentId={selectedTab.documentId}
            path={selectedTab.path}
            active={isActiveGroup}
            readOnly={selectedTab.readOnly}
            focusDecision={focusRequest.decision}
            focusSeq={focusRequest.seq}
            themeVersion={themeVersion}
            fontSize={fontSize}
            lineHeight={lineHeight}
            wordWrap={wordWrap}
            highlighting={highlighting}
            highlightingTheme={highlightingTheme}
            extraPlugins={extraPlugins}
            bindSaveShortcut={bindSaveShortcut}
            onDirtyChange={onDirtyChange}
            onSave={onSave}
          />
        ) : (
          <div className='wb-editor-state' data-testid={`wb-editor-group-empty-${group.id}`}>
            <strong>Empty editor group</strong>
          </div>
        )}

        {isDraggingTab ? (
          <div className='wb-group-drop-overlay' data-testid={`wb-group-drop-overlay-${group.id}`}>
            <GroupEdgeDropTarget groupId={group.id} edge='left' />
            <GroupEdgeDropTarget groupId={group.id} edge='right' />
            <GroupEdgeDropTarget groupId={group.id} edge='top' />
            <GroupEdgeDropTarget groupId={group.id} edge='bottom' />
          </div>
        ) : null}

        {renderGroupOverlay?.(group)}
      </div>
    </div>
  )
}

/**
 * Multi-group recursive editor split layout with `@dnd-kit` tab reorder, cross-group move/copy
 * (hold Alt/Option to copy), and edge-split drop targets. Touch pointers are excluded from tab
 * dragging so horizontal swipe scrolls tabs naturally.
 */
export function EditorGroupLayout({
  documents,
  groups,
  themeVersion,
  fontSize,
  lineHeight,
  wordWrap,
  highlighting,
  highlightingTheme,
  extraPlugins,
  bindSaveShortcut,
  renderTabActions,
  renderGroupOverlay,
  onDirtyChange,
  onSave,
  className,
}: EditorGroupLayoutProps) {
  const snapshot = useSubscribable(groups.groups)
  useOpenDocumentDrafts(documents, groups.groups)
  const [dragMode, setDragMode] = useState<TabPlacement['mode'] | null>(null)
  const sensors = useSensors(
    useSensor(NonTouchPointerSensor, {
      activationConstraint: { distance: 6 },
    }),
  )

  function handleDragStart(event: DragStartEvent): void {
    setDragMode(tabDragMode(event.activatorEvent))
  }

  function handleDragEnd({ active, over, activatorEvent }: DragEndEvent): void {
    setDragMode(null)
    const mode = tabDragMode(activatorEvent)
    const placement = tabDragPlacement(snapshot.root, mode, active, over)
    if (placement) groups.placeTab(placement)
  }

  function renderNode(node: EditorGroupTreeNode): ReactNode {
    if (node.kind === 'group') {
      return (
        <EditorGroupPane
          group={node}
          activeGroupId={snapshot.activeGroupId}
          isDraggingTab={dragMode !== null}
          documents={documents}
          groups={groups}
          themeVersion={themeVersion}
          fontSize={fontSize}
          lineHeight={lineHeight}
          wordWrap={wordWrap}
          highlighting={highlighting}
          highlightingTheme={highlightingTheme}
          extraPlugins={extraPlugins}
          bindSaveShortcut={bindSaveShortcut}
          renderTabActions={renderTabActions}
          renderGroupOverlay={renderGroupOverlay}
          onDirtyChange={onDirtyChange}
          onSave={onSave}
        />
      )
    }

    return (
      <PanelGroup
        splitId={node.id}
        axis={node.axis}
        label='Resize editor groups'
        panels={node.children.map(({ node: child, size }) => ({
          id: child.id,
          size,
          content: renderNode(child),
        }))}
        onResize={(sizes) => groups.resizeSplit?.(node.id, sizes)}
      />
    )
  }

  return (
    <DndContext
      sensors={sensors}
      accessibility={{ announcements: tabDragAnnouncements(snapshot, dragMode ?? 'move') }}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragCancel={() => setDragMode(null)}
    >
      <div data-wb-editor-groups='' className={cx('wb-editor-groups-root', className)}>
        {renderNode(snapshot.root)}
      </div>
    </DndContext>
  )
}
