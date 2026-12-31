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
    readonly order: readonly EditorTabDescriptor[]
    readonly button: HTMLButtonElement
  } | null>(null)

  useEffect(() => {
    const close = pending.current
    if (!close) return
    if (close.groupId === groupId && close.button.isConnected) {
      pending.current = { ...close, order: tabs }
      return
    }
    pending.current = null
    const doc = close.button.ownerDocument
    if (close.groupId !== groupId || doc.activeElement !== doc.body) return
    // One update can close several tabs or insert a new one before the closing tab.
    const index = close.order.findIndex((tab) => tab.id === close.tabId)
    const survivor =
      close.order.find((tab, i) => i > index && nodes.current.has(tab.id)) ??
      close.order.findLast((tab, i) => i < index && nodes.current.has(tab.id))
    if (!survivor) return
    nodes.current.get(survivor.id)?.querySelector<HTMLButtonElement>('[role="tab"]')?.focus()
  }, [groupId, tabs, nodes])

  return (button: HTMLButtonElement, tabId: TabId) => {
    if (pending.current?.button === button) return
    pending.current = { groupId, tabId, order: tabs, button }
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
