import { useLayoutEffect, useRef, type FocusEvent, type RefObject } from 'react'
import { isSameOrInside, parentOf } from '../paths'
import type { FileTreeModel } from '../tree-model'
import { segmentPathAt } from './utils'

const FOCUS_HOLDER = '[data-wb-tree-row], [data-wb-tree-draft]'

/**
 * The tree moves focus only when it removes the row or name field that has it. Focus then goes to
 * the model's focused row, or to the tree itself. Anything that took focus since then keeps it.
 */
export function useTreeFocus(model: FileTreeModel, scrollerRef: RefObject<HTMLElement | null>) {
  const holder = useRef<Element | null>(null)
  // A replaced file list says which paths are gone, but not what they were renamed to.
  const renames = useRef(new Map<string, string>())

  function successor(element: Element): string | undefined {
    const { focusedPath, projection } = model.getSnapshot()
    if (focusedPath !== undefined && projection.rowIndexByPath.has(focusedPath)) return focusedPath
    const path =
      segmentPathAt(element) ?? element.closest<HTMLElement>('[data-wb-tree-row]')?.dataset.path
    if (path === undefined) return undefined
    for (const [from, to] of renames.current) {
      if (!isSameOrInside(path, from)) continue
      // A replaced list can close the renamed folder, so settle for the closest visible parent.
      let target = to + path.slice(from.length)
      while (target !== to && !projection.rowIndexByPath.has(target)) target = parentOf(target)
      if (projection.rowIndexByPath.has(target)) return target
    }
    return undefined
  }

  function rowElement(scroller: HTMLElement, path: string): HTMLElement | undefined {
    const { rows, rowIndexByPath } = model.getSnapshot().projection
    const row = rows[rowIndexByPath.get(path) ?? -1]
    if (row?.type !== 'entry') return undefined
    const elements = scroller.querySelectorAll<HTMLElement>('[data-wb-tree-row]')
    return Array.from(elements).find((element) => element.dataset.path === row.path)
  }

  function restoreFocus(): void {
    const scroller = scrollerRef.current
    const removed = holder.current
    if (!scroller || !removed || removed.isConnected) return
    const { activeElement, body } = scroller.ownerDocument
    if (activeElement && activeElement !== body && activeElement !== scroller) {
      holder.current = null
      return
    }
    const path = successor(removed)
    if (path === undefined) {
      scroller.focus({ preventScroll: true })
      return
    }
    // The focused row is always rendered. One that is new to the model gets focus on the next pass.
    model.setFocusedPath(path, model.getSnapshot().focusModality)
    rowElement(scroller, path)?.focus()
  }

  useLayoutEffect(() => {
    restoreFocus()
    for (const [from, to] of renames.current) {
      if (!model.index.hasPath(from) && model.index.hasPath(to)) renames.current.delete(from)
    }
  })

  return {
    onFocus(event: FocusEvent<HTMLElement>): void {
      if (event.target.closest(FOCUS_HOLDER)) holder.current = event.target
    },
    // React sends no blur for an element it removes. A window switch leaves the element active.
    onBlur(event: FocusEvent<HTMLElement>): void {
      if (event.target.ownerDocument.activeElement !== event.target) holder.current = null
    },
    expectRename(from: string, to: string): void {
      renames.current.set(from, to)
    },
    forgetRename(from: string, to: string): void {
      if (renames.current.get(from) === to) renames.current.delete(from)
    },
  }
}
