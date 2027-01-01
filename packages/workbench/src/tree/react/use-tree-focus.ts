import { useLayoutEffect, useRef, type FocusEvent, type RefObject } from 'react'
import { isSameOrInside, parentOf } from '../paths'
import type { FileTreeModel } from '../tree-model'
import { activeElementNear, rowPathAt } from './utils'

const ROW = '[data-wb-tree-row]'
const FOCUS_HOLDER = `${ROW}, [data-wb-tree-draft]`

interface Held {
  readonly element: Element
  readonly rowPath: string | undefined
}

interface RenameRequest {
  readonly from: string
  readonly to: string
  accepted: boolean
}

/**
 * The tree moves focus only when the row or name field that has it is removed or becomes another
 * row. Focus then goes to the model's current row, or to the tree itself while that row is hidden.
 * Anything that took focus since then keeps it.
 */
export function useTreeFocus(model: FileTreeModel, scrollerRef: RefObject<HTMLElement | null>) {
  const holder = useRef<Held | null>(null)
  const lastPath = useRef<string | undefined>(undefined)
  // A replaced file list says which paths are gone, but not what they were renamed to.
  const renames = useRef(new Set<RenameRequest>())

  /** A closed folder stands for what it hides. A filter hides a row only for a while. */
  function closedFolderOr(path: string): string {
    const { rows, rowIndexByPath } = model.getSnapshot().projection
    let visible = path
    while (visible && !rowIndexByPath.has(visible)) visible = parentOf(visible)
    const row = rows[rowIndexByPath.get(visible) ?? -1]
    return row?.type === 'entry' && !row.expanded ? visible : path
  }

  function renamedPath(path: string): string | undefined {
    for (const { from, to } of renames.current) {
      const next = isSameOrInside(path, from) ? to + path.slice(from.length) : path
      if (isSameOrInside(next, to) && model.getEntryKind(to)) return closedFolderOr(next)
    }
    return undefined
  }

  /** A replaced list clears the current row when its path is gone. A pending move only hides it. */
  function followRename(): void {
    const { focusedPath, focusModality } = model.getSnapshot()
    lastPath.current = focusedPath ?? lastPath.current
    if (lastPath.current === undefined || (focusedPath && model.getEntryKind(focusedPath))) return
    const path = renamedPath(lastPath.current)
    if (path !== undefined) model.setFocusedPath(path, focusModality)
  }

  function restoreFocus(): void {
    const scroller = scrollerRef.current
    const held = holder.current
    if (!scroller || !held) return
    const { draft, focusedPath, focusModality, projection } = model.getSnapshot()
    const { element } = held
    // React keeps the element of a compact row when its last folder changes.
    if (element.isConnected && (draft || rowPathAt(element) === held.rowPath)) return
    const active = activeElementNear(scroller)
    if (active && ![scroller.ownerDocument.body, scroller, element].includes(active)) {
      holder.current = null
      return
    }
    const path = focusedPath === undefined ? undefined : closedFolderOr(focusedPath)
    const index = path === undefined ? undefined : projection.rowIndexByPath.get(path)
    if (index === undefined) {
      if (!element.isConnected) scroller.focus({ preventScroll: true })
      return
    }
    // The current row is always rendered. One that is new to the model gets focus on the next pass.
    model.setFocusedPath(path, focusModality)
    const row = scroller.querySelector<HTMLElement>(`[data-index="${index}"] ${ROW}`)
    if (!row) return
    row.focus()
    holder.current = { element: row, rowPath: rowPathAt(row) }
  }

  useLayoutEffect(() => {
    followRename()
    restoreFocus()
    for (const request of renames.current) {
      const published = !model.index.hasPath(request.from) && model.index.hasPath(request.to)
      if (request.accepted && published) renames.current.delete(request)
    }
  })

  return {
    onFocus({ target }: FocusEvent<HTMLElement>): void {
      if (!target.closest(FOCUS_HOLDER)) return
      holder.current = { element: target, rowPath: rowPathAt(target) }
    },
    // React sends no blur for an element it removes. A window switch leaves the element active.
    onBlur({ target }: FocusEvent<HTMLElement>): void {
      if (activeElementNear(target) !== target) holder.current = null
    },
    expectRename(from: string, to: string): RenameRequest {
      const request = { from, to, accepted: false }
      renames.current.add(request)
      return request
    },
    forgetRename(request: RenameRequest): void {
      renames.current.delete(request)
    },
  }
}
