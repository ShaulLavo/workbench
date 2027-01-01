import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { FileTreeModel, TreeEntryRow } from '../tree-model'
import { activeElementNear, canFocusRenamed, onFocusMove, type FocusedRow } from './utils'

/** `order` counts the submitted names. `canFocus` turns false once the user has moved on. */
export interface RenameReply {
  readonly order: number
  readonly canFocus: () => boolean
}

interface FocusRequest {
  readonly path: string
  readonly seq: number
  readonly reply?: RenameReply
}

/** The row that should get focus once it is rendered. A rename's reply can ask for it late. */
export function useRowFocus(model: FileTreeModel, scrollerRef: RefObject<HTMLElement | null>) {
  const [request, setRequest] = useState<FocusRequest | null>(null)
  const renames = useRef(0)
  const focusedRow = useRef<FocusedRow | null>(null)
  // Replies to overlapping renames may each move focus on, but never back to an older one.
  const lastReply = useRef<{ readonly row: Element; readonly order: number } | null>(null)

  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    const canFocus = request?.reply?.canFocus
    if (!scroller || !canFocus) return
    return onFocusMove(scroller, () => {
      if (!canFocus()) setRequest((current) => (current === request ? null : current))
    })
  }, [request, scrollerRef])

  /** Call this when a name is submitted, and the result once the host has answered. */
  function submitRename(): (formerPath: string) => RenameReply {
    renames.current += 1
    const order = renames.current
    return (formerPath) => ({
      order,
      canFocus() {
        const scroller = scrollerRef.current
        const last = lastReply.current
        const earlierRow = last && last.order < order ? last.row : undefined
        return (
          scroller !== null &&
          canFocusRenamed(model, scroller, formerPath, earlierRow, focusedRow.current)
        )
      },
    })
  }

  function handleRowFocus(focusedEntry: TreeEntryRow): void {
    const scroller = scrollerRef.current
    const element = scroller && activeElementNear(scroller)
    focusedRow.current = element ? { element, path: focusedEntry.path } : null
    const current = model.getSnapshot()
    const alreadyFocused =
      current.focusedPath === focusedEntry.path ||
      (focusedEntry.segments?.some((seg) => seg.path === current.focusedPath) ?? false)
    if (alreadyFocused) return
    model.setFocusedPath(
      focusedEntry.path,
      current.focusedPath === undefined ? 'keyboard' : current.focusModality,
    )
  }

  function handleBeforeFocus(row: HTMLElement): boolean {
    const reply = request?.reply
    if (!reply) return true
    if (!reply.canFocus()) return false
    lastReply.current = { row, order: reply.order }
    return true
  }

  function handleFocusHandled(seq: number): void {
    setRequest((current) => (current && current.seq === seq ? null : current))
  }

  return {
    focusRequest: request,
    setFocusRequest: setRequest,
    submitRename,
    handleRowFocus,
    handleBeforeFocus,
    handleFocusHandled,
  }
}
