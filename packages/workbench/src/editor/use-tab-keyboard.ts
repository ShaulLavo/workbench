import type { KeyboardEvent, RefObject } from 'react'
import type { EditorTabDescriptor, GroupId, TabId } from '../core/index'
import { useTabCloseFocus } from './use-tab-close-focus'
import { nextTabIndexForKey } from './utils/tab-keys'

/** Arrow, Home, End and Delete handling for one group's tabs, given each tab's `BarTab` node. */
export function useTabKeyboard(
  groupId: GroupId,
  tabs: readonly EditorTabDescriptor[],
  nodes: RefObject<ReadonlyMap<TabId, HTMLDivElement>>,
  onCloseTab: (groupId: GroupId, tabId: TabId) => void,
) {
  const rememberClose = useTabCloseFocus(groupId, tabs, nodes)

  return (index: number, event: KeyboardEvent<HTMLButtonElement>): void => {
    const tab = tabs[index]
    if (tab && event.key === 'Delete') {
      event.preventDefault()
      rememberClose(event.currentTarget, tab.id)
      onCloseTab(groupId, tab.id)
      return
    }
    const nextIndex = nextTabIndexForKey(event.key, index, tabs.length)
    if (nextIndex === null) return
    event.preventDefault()
    const nextTab = tabs[nextIndex]
    if (!nextTab) return
    nodes.current.get(nextTab.id)?.querySelector<HTMLButtonElement>('[role="tab"]')?.focus()
  }
}
