import type { BoundFileTreeAdapter } from '../adapter-bridge'
import { ancestorsOf, isSameOrInside } from '../paths'
import type { FileTreeModel, TreeDraft, TreeEntryRow } from '../tree-model'

export function segmentPathAt(target: EventTarget): string | undefined {
  return (target as Element).closest<HTMLElement>('[data-wb-drop-segment]')?.dataset.wbDropSegment
}

/** The document reports only the host of a shadow root. The root knows which element has focus. */
export function activeElementNear(node: Element): Element | null {
  const root = node.getRootNode() as Document | ShadowRoot
  if (root.activeElement) return root.activeElement
  // React can restore focus to the shadow host itself when the name field unmounts.
  const active = node.ownerDocument.activeElement
  return 'host' in root && active === root.host ? null : active
}

export interface FocusedRow {
  readonly element: Element
  readonly path: string
}

/** True until the user opens another name field or focuses anything but the row being renamed. */
export function canFocusRenamed(
  model: FileTreeModel,
  scroller: HTMLElement,
  formerPath: string,
  earlierReply: Element | undefined,
  focusedRow: FocusedRow | null,
): boolean {
  if (model.getSnapshot().draft) return false
  const active = activeElementNear(scroller)
  if (!active || active === scroller || active === scroller.ownerDocument.body) return true
  if (active === earlierReply) return true
  if (!scroller.contains(active)) return false
  // A compact row can keep focus while React reuses its element for the parent folder.
  if (active === focusedRow?.element && isSameOrInside(focusedRow.path, formerPath)) return true
  // When the host throws at once, the closing name field still has focus.
  if (active.closest('[data-wb-inline-rename]')) return true
  const path = active.closest<HTMLElement>('[data-wb-tree-row]')?.dataset.path
  return path !== undefined && isSameOrInside(path, formerPath)
}

/** Focus that moves within a shadow root never reaches the document. */
export function onFocusMove(scroller: HTMLElement, listener: () => void): () => void {
  const roots = new Set([scroller.getRootNode(), scroller.ownerDocument])
  for (const root of roots) root.addEventListener('focusin', listener)
  return () => {
    for (const root of roots) root.removeEventListener('focusin', listener)
  }
}

export function rowForAction(row: TreeEntryRow, path: string | undefined): TreeEntryRow {
  if (!path || path === row.path) return row
  const segment = row.segments?.find((candidate) => candidate.path === path)
  if (!segment) return row

  // Compacted ancestors are loaded and open. The last folder owns the row's Git flags.
  const { type, key, kind, depth, ancestorPaths } = row
  return {
    ...segment,
    type,
    key,
    kind,
    depth,
    ancestorPaths,
    expanded: true,
    loading: false,
    editing: false,
  }
}

export function visibleDragSources(model: FileTreeModel, path: string): string[] {
  const { selected, projection } = model.getSnapshot()
  if (!selected.has(path)) return [path]
  return Array.from(selected).filter((source) => projection.rowIndexByPath.has(source))
}

/** True while only a pending create or rename provides the folder. No listing can confirm it yet. */
function isUnsavedDirectory(model: FileTreeModel, path: string): boolean {
  const { index } = model
  return index.getKind(path) === DIRECTORY && index.getConfirmedKind(path) !== DIRECTORY
}

export const DraftMode = { create: 'create', rename: 'rename' } as const
export const DIRECTORY = 'directory'
const LOADED = 'loaded'
const LOAD_ERROR = 'error'

/** Drops a name field that a filter or a closed folder hides, so it cannot block the next one. */
export function clearHiddenDraft(model: FileTreeModel): void {
  const { draft, projection } = model.getSnapshot()
  if (draft && projection.draftRowIndex < 0 && projection.editingRowIndex < 0)
    model.setDraft(undefined)
}

export function openTreeDraft(model: FileTreeModel, draft: TreeDraft): void {
  if (
    draft.mode === DraftMode.create &&
    draft.parent &&
    model.index.getKind(draft.parent) !== DIRECTORY
  )
    return
  if (draft.mode === DraftMode.rename && !model.index.hasPath(draft.path)) return
  if (model.getSnapshot().filter) model.setFilter('')
  if (draft.mode === DraftMode.rename) {
    model.expandAllAncestors(draft.path)
    if (!model.getSnapshot().projection.rowIndexByPath.has(draft.path)) return
  }
  model.setDraft(draft)
}

export async function prepareLazyDraft(
  model: FileTreeModel,
  bound: BoundFileTreeAdapter,
  draft: TreeDraft,
  active: () => boolean,
): Promise<void> {
  const creating = draft.mode === DraftMode.create
  if (creating && isUnsavedDirectory(model, draft.parent)) {
    openTreeDraft(model, draft)
    return
  }
  const dirs = [''].concat(ancestorsOf(creating ? draft.parent : draft.path))
  if (creating) dirs.push(draft.parent)
  const ready = (dir: string) =>
    model.index.getDirectoryLoadState(dir).status === LOADED && !bound.isDirectoryStale(dir)
  for (const dir of dirs) {
    if (!active()) return
    // A search result can name a directory that no longer exists. Only its parent can confirm it.
    if (creating && dir && model.index.getConfirmedKind(dir) !== DIRECTORY) {
      throw new Error(`Folder no longer available: ${dir}`)
    }
    if (ready(dir)) continue
    await bound.ensureDirectoryLoaded(dir, { force: true })
    if (!active()) return
    const load = model.index.getDirectoryLoadState(dir)
    if (load.status === LOAD_ERROR) throw new Error(load.message)
    if (!ready(dir)) throw new Error(`The folder changed before ${draft.mode}`)
  }
  if (creating && (!dirs.every(ready) || model.index.getKind(draft.parent) !== DIRECTORY)) {
    throw new Error('The folder changed before creation')
  }
  openTreeDraft(model, draft)
}
