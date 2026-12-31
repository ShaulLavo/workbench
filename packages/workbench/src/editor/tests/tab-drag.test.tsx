import { act } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { cleanupMounted, mount } from '../../tests/mount'
import { EditorTabBar } from '../editor-tab-bar'

afterEach(cleanupMounted)

test.each([280, 50])('Escape cancels a tab drag released at x=%i', (releaseX) => {
  const onReorder = vi.fn()
  const onSelect = vi.fn()
  const host = mount(
    <EditorTabBar
      groupId='main'
      tabs={['a', 'b', 'c'].map((id) => ({
        id,
        documentId: id,
        kind: 'file',
        label: id,
        title: id,
      }))}
      selectedTabId='b'
      onSelectTab={onSelect}
      onCloseTab={vi.fn()}
      onReorderTab={onReorder}
    />,
  )
  const tabs = host.querySelectorAll<HTMLElement>('[data-wb-tab]')
  for (const [index, tab] of tabs.entries()) {
    tab.getBoundingClientRect = () => new DOMRect(index * 100, 0, 100, 32)
  }
  const source = tabs[0]!.querySelector('button')!
  const pointer = (type: string, clientX: number) => {
    const event = new PointerEvent(type, {
      bubbles: true,
      pointerId: 1,
      pointerType: 'mouse',
      clientX,
    })
    act(() => {
      source.dispatchEvent(event)
    })
  }

  pointer('pointerdown', 50)
  pointer('pointermove', 280)
  expect(tabs[0]!.dataset.dragging).toBe('true')
  act(() => {
    source.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  expect.soft(tabs[0]!.dataset.dragging).toBeUndefined()
  pointer('pointermove', releaseX)
  expect.soft(tabs[0]!.dataset.dragging).toBeUndefined()
  pointer('pointerup', releaseX)
  if (releaseX === 50) source.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
  expect(onReorder).not.toHaveBeenCalled()
  expect(onSelect).not.toHaveBeenCalled()

  pointer('pointerdown', 50)
  pointer('pointermove', 280)
  pointer('pointerup', 280)
  expect(onReorder).toHaveBeenCalledExactlyOnceWith('main', 0, 2, 'a')
})
