import { isSameOrInside } from '../paths'
import type { FileTreeModel } from '../tree-model'

// The host can confirm a rename before or after it publishes the renamed rows.
// Check both times so restoring focus never blurs and submits a newer edit.
export function trackRenameFocus(model: FileTreeModel, scroller: HTMLElement | null, from: string) {
  const previousPath = model.getSnapshot().focusedPath
  return (target: string) => {
    const { draft, focusedPath } = model.getSnapshot()
    if (draft || !scroller) return false

    const { activeElement, body } = scroller.ownerDocument
    if (activeElement === body)
      return !focusedPath || focusedPath === previousPath || isSameOrInside(focusedPath, target)

    // A compact row can represent the source folder and a whole chain of children.
    const row = activeElement?.closest('[data-wb-tree-row]')
    if (!row || !scroller.contains(row) || target === from) return false
    return isSameOrInside(row.getAttribute('data-path') ?? '', from)
  }
}
