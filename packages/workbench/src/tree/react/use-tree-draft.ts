import { useLayoutEffect, useRef, type RefObject } from 'react'
import type { EntryKind, FileSystemAdapter } from '../../core/index'
import type { BoundFileTreeAdapter } from '../adapter-bridge'
import { baseName, isTreePath, normalizeTreePath } from '../paths'
import type { FileTreeModel, TreeDraft } from '../tree-model'
import { clearHiddenDraft, DIRECTORY, DraftMode, openTreeDraft, prepareLazyDraft } from './utils'

export function useTreeDraft(
  model: FileTreeModel,
  adapter: FileSystemAdapter | undefined,
  boundRef: RefObject<BoundFileTreeAdapter | null>,
  scrollerRef: RefObject<HTMLElement | null>,
  isCurrentlyWritable: () => boolean,
  readOnly: boolean,
  onError: ((message: string, error: unknown) => void) | undefined,
) {
  const pending = useRef<(() => void) | null>(null)
  const report = useRef(onError)
  useLayoutEffect(() => {
    report.current = onError
  }, [onError])
  useLayoutEffect(() => () => pending.current?.(), [readOnly])

  // A field that opens after a slow listing must not take focus from where the user went.
  function watchFocus(): () => boolean {
    const scroller = scrollerRef.current
    const origin = scroller?.ownerDocument.activeElement
    return () => {
      const active = scroller?.ownerDocument.activeElement
      if (!active || active === origin || active === active.ownerDocument.body) return false
      return !scroller?.contains(active)
    }
  }

  function begin(draft: TreeDraft): void {
    if (!isCurrentlyWritable()) return
    pending.current?.()
    clearHiddenDraft(model)
    const { filter, focusedPath, draft: editing } = model.getSnapshot()
    if (!adapter?.lazy || (draft.mode === DraftMode.create && (!filter || !draft.parent))) {
      openTreeDraft(model, draft)
      return
    }
    const bound = boundRef.current
    if (!bound || editing) return
    const cancel = () => {
      if (pending.current !== cancel) return
      pending.current = null
      stopModel()
      stopWritable()
    }
    const check = () => {
      const current = model.getSnapshot()
      // The listing itself can remove the focused result. Report that failure to the host.
      const movedOn =
        current.filter !== filter ||
        (current.focusedPath !== undefined && current.focusedPath !== focusedPath)
      if (!isCurrentlyWritable() || current.draft || (draft.mode === DraftMode.create && movedOn))
        cancel()
    }
    const stopModel = model.subscribe(check)
    const stopWritable = adapter.writable.subscribe(check)
    pending.current = cancel
    const active = () =>
      pending.current === cancel && boundRef.current === bound && isCurrentlyWritable()
    const focusMoved = watchFocus()
    const open = () => {
      if (!focusMoved()) openTreeDraft(model, draft)
    }
    void prepareLazyDraft(model, bound, draft, active, open)
      .catch((error: unknown) => {
        if (!active()) return
        const message =
          draft.mode === DraftMode.create
            ? `Unable to create in ${draft.parent}`
            : `Unable to rename ${baseName(draft.path)}`
        report.current?.(message, error)
      })
      .finally(cancel)
  }

  function beginCreate(parent: string, kind: EntryKind): void {
    if (!isTreePath(parent) || (parent && model.getEntryKind(parent) !== DIRECTORY)) return
    begin({ mode: DraftMode.create, parent, kind })
  }

  function beginRename(rawPath: string): void {
    const path = normalizeTreePath(rawPath)
    if (path) begin({ mode: DraftMode.rename, path })
  }

  return { beginCreate, beginRename }
}
