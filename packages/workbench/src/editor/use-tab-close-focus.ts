import { useEffect, useRef, type RefObject } from 'react'
import type { EditorTabDescriptor, GroupId, TabId } from '../core/index'

export function useTabCloseFocus(
  groupId: GroupId,
  tabs: readonly EditorTabDescriptor[],
  nodes: RefObject<ReadonlyMap<TabId, HTMLDivElement>>,
) {
  const pending = useRef<{
    readonly groupId: GroupId
    readonly tabId: TabId
    readonly index: number
    readonly button: HTMLButtonElement
  } | null>(null)

  useEffect(() => {
    const close = pending.current
    if (!close) return
    if (close.groupId === groupId && close.button.isConnected) {
      // Other tabs may move or close while the host decides.
      const index = tabs.findIndex((tab) => tab.id === close.tabId)
      if (index >= 0 && index !== close.index) pending.current = { ...close, index }
      return
    }
    pending.current = null
    const doc = close.button.ownerDocument
    if (close.groupId !== groupId || doc.activeElement !== doc.body) return
    const survivor = tabs[close.index] ?? tabs.at(-1)
    if (!survivor) return
    nodes.current.get(survivor.id)?.querySelector<HTMLButtonElement>('[role="tab"]')?.focus()
  }, [groupId, tabs, nodes])

  return (button: HTMLButtonElement, index: number) => {
    if (pending.current?.button === button) return
    pending.current = { groupId, tabId: tabs[index]!.id, index, button }
    // Moving a keyed tab can blur it before React restores focus in the same commit.
    const onBlur = () => queueMicrotask(checkFocus)
    function checkFocus() {
      const root = button.getRootNode()
      if (button.isConnected && 'activeElement' in root && root.activeElement === button) return
      button.removeEventListener('blur', onBlur)
      if (button.isConnected && pending.current?.button === button) pending.current = null
    }
    button.addEventListener('blur', onBlur)
  }
}
