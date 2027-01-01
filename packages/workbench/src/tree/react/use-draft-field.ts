import { useCallback, useLayoutEffect, useRef, type RefCallback, type RefObject } from 'react'
import { renameSelection } from '../paths'
import type { FileTreeModel, FileTreeStateSnapshot } from '../tree-model'
import { DraftMode } from './utils'

export interface TreeDraftField {
  readonly id: number
  readonly text: string
  readonly onChange: (text: string) => void
  readonly inputRef: RefCallback<HTMLInputElement>
}

export function useDraftField(
  model: FileTreeModel,
  { draft, draftId }: FileTreeStateSnapshot,
  scroller: RefObject<HTMLElement | null>,
): TreeDraftField | undefined {
  const opened = useRef(draftId)
  const selection = useRef<Parameters<HTMLInputElement['setSelectionRange']> | null>(null)
  const mode = draft?.mode

  useLayoutEffect(() => {
    opened.current = draftId
    selection.current = null
    const doc = scroller.current?.ownerDocument
    if (!mode || !doc) return
    // An editor can gain and lose focus before the row comes back.
    const forget = () => {
      selection.current = null
    }
    doc.addEventListener('focusin', forget, true)
    return () => doc.removeEventListener('focusin', forget, true)
  }, [draftId, mode, scroller])

  const inputRef = useCallback(
    (input: HTMLInputElement | null) => {
      if (!input) return
      const first = opened.current !== draftId
      opened.current = draftId
      const saved = selection.current
      selection.current = null
      const doc = input.ownerDocument
      if (first || (saved && doc.activeElement === doc.body)) {
        input.focus()
        if (first && mode === DraftMode.rename)
          input.setSelectionRange(...renameSelection(input.value))
        if (!first && saved) input.setSelectionRange(...saved)
      }
      return () => {
        if (!input.matches(':focus')) return
        selection.current = [
          input.selectionStart,
          input.selectionEnd,
          input.selectionDirection ?? undefined,
        ]
      }
    },
    [draftId, mode],
  )

  if (!draft) return undefined
  return { id: draftId, text: draft.text, onChange: (text) => model.setDraftText(text), inputRef }
}
