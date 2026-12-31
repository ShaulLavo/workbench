import { act, StrictMode } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import type { EditorTabDescriptor } from '../../core/index'
import { cleanupMounted, mount, rerender } from '../../tests/mount'
import { EditorTabBar } from '../editor-tab-bar'

afterEach(cleanupMounted)

function press(key: string) {
  act(() => {
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
  })
}

function fixture(initial = 'abc') {
  const onCloseTab = vi.fn()
  const onSelectTab = vi.fn()
  function strip(ids: string, groupId = 'main') {
    const tabs = Array.from(ids, (id): EditorTabDescriptor => ({
      id,
      documentId: id,
      kind: 'file',
      label: id,
      title: id,
    }))
    return (
      <StrictMode>
        <EditorTabBar
          groupId={groupId}
          tabs={tabs}
          selectedTabId={tabs[0]?.id ?? null}
          onCloseTab={onCloseTab}
          onSelectTab={onSelectTab}
        />
        <input />
      </StrictMode>
    )
  }
  const host = mount(strip(initial))
  const [a, b, c] = host.querySelectorAll<HTMLButtonElement>('[role="tab"]')
  a!.focus()
  press('ArrowRight')
  expect(document.activeElement).toBe(b)
  press('Delete')
  expect(onCloseTab).toHaveBeenCalledExactlyOnceWith('main', 'b')
  expect(document.activeElement).toBe(b)
  return {
    a,
    b,
    c,
    onCloseTab,
    onSelectTab,
    outside: host.querySelector('input')!,
    publish: (ids: string, groupId?: string) => act(() => rerender(strip(ids, groupId))),
  }
}

test('Delete waits for removal, then focuses the next tab or the previous one at the end', () => {
  const { a, b, c, publish, onCloseTab, onSelectTab } = fixture()
  publish('abc')
  expect(document.activeElement).toBe(b)
  publish('ac')
  expect(document.activeElement).toBe(c)
  press('ArrowRight')
  expect(document.activeElement).toBe(a)
  press('End')
  press('Delete')
  expect(onCloseTab).toHaveBeenLastCalledWith('main', 'c')
  publish('a')
  expect(document.activeElement).toBe(a)
  expect(onSelectTab).not.toHaveBeenCalled()
})

test('a delayed keyboard close leaves a later focus choice alone', () => {
  const { outside, publish } = fixture()
  outside.focus()
  publish('ac')
  expect(document.activeElement).toBe(outside)
})

test('switching groups cancels keyboard close focus recovery', () => {
  const { publish } = fixture()
  publish('xy', 'other')
  expect(document.activeElement).toBe(document.body)
})

test('keyboard close recovery expires when focus leaves the strip before publication', async () => {
  const { outside, publish } = fixture()
  outside.focus()
  outside.blur()
  await Promise.resolve()
  publish('ac')
  expect(document.activeElement).toBe(document.body)
})

test('keyboard close survives a temporary blur while React moves the focused tab', async () => {
  const { b, c, publish } = fixture()
  b!.blur()
  publish('acb')
  b!.focus()
  await Promise.resolve()
  publish('ac')
  expect(document.activeElement).toBe(c)
})

test.each([true, false])(
  'overlapping closes focus the next surviving tab (published separately: %s)',
  (separate) => {
    const { publish, onCloseTab } = fixture('abcde')
    press('ArrowRight')
    press('Delete')
    expect(onCloseTab).toHaveBeenLastCalledWith('main', 'c')
    if (separate) publish('acde')
    publish('ade')
    expect(document.activeElement?.textContent?.trim()).toBe('d')
  },
)

test.each([
  ['cde', 'c'],
  ['xacde', 'c'],
  ['ae', 'e'],
  ['xa', 'a'],
])('Delete follows its surviving neighbors when the host publishes %s', (remaining, next) => {
  const { publish } = fixture('abcde')
  publish(remaining)
  expect(document.activeElement?.textContent?.trim()).toBe(next)
})

test('returning to the same focused tab after window blur keeps the close request', async () => {
  const { b, c, publish } = fixture()
  // An inactive window loses :focus but keeps its active element.
  const matches = vi.spyOn(b!, 'matches').mockReturnValue(false)
  b!.dispatchEvent(new FocusEvent('blur'))
  await Promise.resolve()
  matches.mockRestore()
  expect(document.activeElement).toBe(b)
  publish('ac')
  expect(document.activeElement).toBe(c)
})
