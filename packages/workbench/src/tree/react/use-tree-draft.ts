import { useLayoutEffect, useRef, type RefObject } from 'react'
import type { EntryKind, FileSystemAdapter } from '../../core/index'
import type { BoundFileTreeAdapter } from '../adapter-bridge'
import { baseName, isTreePath, normalizeTreePath } from '../paths'
import type { FileTreeModel, TreeDraft } from '../tree-model'
import {
  activeElementNear,
  clearHiddenDraft,
  DIRECTORY,
  DraftMode,
  openTreeDraft,
  prepareLazyDraft,
} from './utils'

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
    if (!bound) return
    if (editing) {
      const scroller = scrollerRef.current
      const active = scroller && activeElementNear(scroller)
      if (active?.closest('[data-wb-inline-rename]') && scroller?.contains(active)) return
      model.setDraft(undefined)
    }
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
    void prepareLazyDraft(model, bound, draft, active)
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
    begin({ mode: DraftMode.create, parent, kind, text: '' })
  }

  function beginRename(rawPath: string): void {
    const path = normalizeTreePath(rawPath)
    if (path) begin({ mode: DraftMode.rename, path, text: baseName(path) })
  }

  return { beginCreate, beginRename }
}
