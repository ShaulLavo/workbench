import { useEffect, useRef, type RefObject } from 'react'
import type { EditorTabDescriptor, GroupId, TabId } from '../core/index'

export function useTabCloseFocus(
  groupId: GroupId,
  tabs: readonly EditorTabDescriptor[],
  nodes: RefObject<ReadonlyMap<TabId, HTMLDivElement>>,
) {
  const pending = useRef<{
    readonly groupId: GroupId
    readonly index: number
    readonly button: HTMLButtonElement
  } | null>(null)

  useEffect(() => {
    const close = pending.current
    if (!close) return
    if (close.groupId === groupId && close.button.isConnected) return
    pending.current = null
    const doc = close.button.ownerDocument
    if (close.groupId !== groupId || doc.activeElement !== doc.body) return
    const survivor = tabs[close.index] ?? tabs.at(-1)
    if (!survivor) return
    nodes.current.get(survivor.id)?.querySelector<HTMLButtonElement>('[role="tab"]')?.focus()
  }, [groupId, tabs, nodes])

  return (button: HTMLButtonElement, index: number) => {
    if (pending.current?.button === button) return
    pending.current = { groupId, index, button }
    // Moving a keyed tab can blur it before React restores focus in the same commit.
    const onBlur = () => queueMicrotask(checkFocus)
    function checkFocus() {
      if (button.isConnected && button.matches(':focus')) return
      button.removeEventListener('blur', onBlur)
      if (button.isConnected && pending.current?.button === button) pending.current = null
    }
    button.addEventListener('blur', onBlur)
  }
}
