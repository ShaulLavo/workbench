import type { Active, Announcements, Over } from '@dnd-kit/core'
import { hasSortableData } from '@dnd-kit/sortable'
import type {
  EditorGroupsSnapshot,
  EditorGroupTreeNode,
  GroupId,
  TabId,
  TabPlacement,
} from '../../core/index'
import { applyTabPlacement, findGroupNode, listGroupNodes } from './model'

export const DropKind = { Tab: 'editor-tab', Group: 'group-body', Edge: 'group-edge' } as const

type PlacementTarget = TabPlacement['target']
export type SplitEdge = Extract<PlacementTarget, { readonly kind: 'edge' }>['edge']

interface DraggedTab {
  readonly kind: typeof DropKind.Tab
  readonly groupId: GroupId
  readonly tabId: TabId
}

export type TabDropTarget =
  | DraggedTab
  | { readonly kind: typeof DropKind.Group; readonly groupId: GroupId }
  | { readonly kind: typeof DropKind.Edge; readonly groupId: GroupId; readonly edge: SplitEdge }

const edgePlace = {
  left: 'to the left of',
  right: 'to the right of',
  top: 'above',
  bottom: 'below',
} as const satisfies Record<SplitEdge, string>

/** Holding Alt or Option when the drag starts copies the tab. */
export function tabDragMode(activator: Event | null): TabPlacement['mode'] {
  return activator instanceof MouseEvent && activator.altKey ? 'copy' : 'move'
}

function moveAnchor(root: EditorGroupTreeNode, active: Active, over: Over, target: DraggedTab) {
  if (!hasSortableData(active) || !hasSortableData(over)) return target.tabId
  const from = active.data.current.sortable
  const to = over.data.current.sortable
  if (from.containerId !== to.containerId || from.index >= to.index) return target.tabId
  // The sortable preview shifts the hovered tab left when moving right.
  return findGroupNode(root, target.groupId)?.tabs[to.index + 1]?.id ?? null
}

/** Where a drop would put the dragged tab, or null when it would stay where it is. */
export function tabDragPlacement(
  root: EditorGroupTreeNode,
  mode: TabPlacement['mode'],
  active: Active,
  over: Over | null,
): TabPlacement | null {
  const tabId = (active.data.current as DraggedTab | undefined)?.tabId
  const target = over?.data.current as TabDropTarget | undefined
  if (!tabId || !over || !target) return null
  const { groupId } = target

  if (target.kind === DropKind.Edge) {
    return { tabId, mode, target: { kind: 'edge', groupId, edge: target.edge } }
  }
  if (target.kind === DropKind.Group) return { tabId, mode, target: { kind: 'group', groupId } }
  if (mode === 'copy') {
    return { tabId, mode, target: { kind: 'strip', groupId, beforeTabId: target.tabId } }
  }
  if (target.tabId === tabId) return null
  const beforeTabId = moveAnchor(root, active, over, target)
  return { tabId, mode, target: { kind: 'strip', groupId, beforeTabId } }
}

function tabName(root: EditorGroupTreeNode, tabId: TabId | undefined): string {
  const tabs = listGroupNodes(root).flatMap((group) => group.tabs)
  return tabs.find((tab) => tab.id === tabId)?.label ?? 'the tab'
}

function describePlace(root: EditorGroupTreeNode, target: PlacementTarget): string {
  const groups = listGroupNodes(root)
  const position = groups.findIndex((group) => group.id === target.groupId) + 1
  const group = groups.length > 1 ? `group ${position}` : 'the current group'
  if (target.kind === 'edge') return `in a new group ${edgePlace[target.edge]} ${group}`
  if (target.kind === 'group' || target.beforeTabId === null) return `at the end of ${group}`
  const before = `before ${tabName(root, target.beforeTabId)}`
  return groups.length > 1 ? `${before} in ${group}` : before
}

/** Speech for a tab drag. dnd-kit's own messages read out the internal drag and drop ids. */
export function tabDragAnnouncements(
  snapshot: EditorGroupsSnapshot,
  mode: TabPlacement['mode'],
): Announcements {
  const { root } = snapshot
  const nameOf = (active: Active) =>
    tabName(root, (active.data.current as DraggedTab | undefined)?.tabId)
  const subject = (active: Active) =>
    mode === 'copy' ? `a copy of ${nameOf(active)}` : nameOf(active)
  const placeOf = (active: Active, over: Over | null) => {
    const placement = tabDragPlacement(root, mode, active, over)
    if (!placement || applyTabPlacement(snapshot, placement) === snapshot) return null
    return describePlace(root, placement.target)
  }

  return {
    onDragStart: ({ active }) => `Picked up ${nameOf(active)}.`,
    onDragOver({ active, over }) {
      const place = placeOf(active, over)
      // This replaces the pick-up message at once, so it has to name the tab again.
      if (!place) return `Dragging ${nameOf(active)}. Dropping it here changes nothing.`
      return `Drop ${subject(active)} ${place}.`
    },
    onDragEnd({ active, over }) {
      const place = placeOf(active, over)
      if (!place) return `${nameOf(active)} stays where it was.`
      return `Dropped ${subject(active)} ${place}.`
    },
    onDragCancel: ({ active }) => `Drag cancelled. ${nameOf(active)} stays where it was.`,
  }
}
