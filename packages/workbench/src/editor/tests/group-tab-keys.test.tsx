import { act, StrictMode } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import {
  createSubscribable,
  type EditorDocumentAdapter,
  type EditorGroupAdapter,
  type EditorGroupNode,
  type EditorGroupsSnapshot,
} from '../../core/index'
import { cleanupMounted, mount } from '../../tests/mount'
import { EditorGroupLayout } from '../groups/index'

afterEach(cleanupMounted)

const documents: EditorDocumentAdapter = {
  getConflict: () => createSubscribable(undefined),
  loadDocument: async (id) => ({ text: id, revision: '1', byteLength: id.length }),
  saveDocument: async () => ({ written: true, nextRevision: '2' }),
}

function group(id: string, tabs: string, selected = tabs[0] ?? null): EditorGroupNode {
  return {
    kind: 'group',
    id,
    selectedTabId: selected,
    tabs: Array.from(tabs, (tab) => ({
      id: tab,
      documentId: tab,
      kind: 'file',
      label: tab,
      title: tab,
    })),
  }
}

function snapshot(left: EditorGroupNode, right: EditorGroupNode): EditorGroupsSnapshot {
  return {
    activeGroupId: left.id,
    root: {
      kind: 'split',
      id: 'split',
      axis: 'horizontal',
      children: [
        { node: left, size: 50 },
        { node: right, size: 50 },
      ],
    },
  }
}

const right = group('right', 'xyz')

async function fixture(tabs: string, selected?: string) {
  const state = createSubscribable(snapshot(group('left', tabs, selected), right))
  const closeTabs = vi.fn<EditorGroupAdapter['closeTabs']>()
  const selectTab = vi.fn<EditorGroupAdapter['selectTab']>()
  const groups: EditorGroupAdapter = {
    groups: state,
    selectTab,
    closeTabs,
    openDocument() {},
    pinTab() {},
    placeTab() {},
  }
  const host = mount(
    <StrictMode>
      <EditorGroupLayout documents={documents} groups={groups} highlighting={false} />
    </StrictMode>,
  )
  await act(async () => {})
  return {
    host,
    closeTabs,
    selectTab,
    focus: (id: string) => tab(host, id).focus(),
    publish: (next: EditorGroupsSnapshot) => act(async () => state.set(next)),
  }
}

function tab(host: HTMLElement, id: string) {
  return host.querySelector<HTMLButtonElement>(`[data-testid="wb-editor-tab-${id}"] [role="tab"]`)!
}

function press(key: string) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
  act(() => {
    document.activeElement?.dispatchEvent(event)
  })
  return event.defaultPrevented
}

const focused = () => document.activeElement?.textContent?.trim()

test('arrows, Home and End move focus inside one group without selecting a tab', async () => {
  const f = await fixture('abc')
  f.focus('a')
  const visited = ['ArrowRight', 'End', 'ArrowRight', 'ArrowLeft', 'Home'].map((key) => {
    expect(press(key)).toBe(true)
    return focused()
  })
  expect(visited).toEqual(['b', 'c', 'a', 'c', 'a'])
  expect(press('a')).toBe(false)
  f.focus('z')
  press('ArrowRight')
  expect(focused()).toBe('x')
  expect(f.selectTab).not.toHaveBeenCalled()
  expect(f.closeTabs).not.toHaveBeenCalled()
})

test('a declined Delete keeps focus and the keys on the same grouped tab', async () => {
  const f = await fixture('abc')
  f.focus('b')
  expect(press('Delete')).toBe(true)
  expect(f.closeTabs).toHaveBeenCalledExactlyOnceWith('left', ['b'])
  await f.publish(snapshot(group('left', 'abc'), right))
  expect(focused()).toBe('b')
  press('ArrowRight')
  expect(focused()).toBe('c')
})

test.each([
  { selected: 'a', close: 'b', remaining: 'ac', next: 'c' },
  { selected: 'b', close: 'b', remaining: 'ac', next: 'c' },
  { selected: 'a', close: 'c', remaining: 'ab', next: 'b' },
])('Delete moves focus to the neighbor in its group %o', async (item) => {
  const { selected, close, remaining, next } = item
  const f = await fixture('abc', selected)
  f.focus(close)
  press('Delete')
  await f.publish(snapshot(group('left', remaining), right))
  expect(focused()).toBe(next)
  press('Home')
  expect(focused()).toBe('a')
})

test('Delete on the last tab empties its group and leaves the other group alone', async () => {
  const f = await fixture('a')
  f.focus('a')
  expect(press('ArrowRight')).toBe(false)
  press('Delete')
  expect(f.closeTabs).toHaveBeenCalledExactlyOnceWith('left', ['a'])
  await f.publish(snapshot(group('left', ''), right))
  expect(f.host.querySelector('[data-testid="wb-editor-group-empty-left"]')).not.toBeNull()
  expect(document.activeElement).toBe(document.body)
  f.focus('x')
  press('End')
  expect(focused()).toBe('z')
})

test('each group offers only its selected tab to the Tab key', async () => {
  const f = await fixture('abc', 'b')
  const stops = Array.from(
    f.host.querySelectorAll<HTMLElement>('[role="tablist"] [tabindex="0"]'),
    (element) => [element.getAttribute('role'), element.textContent?.trim()],
  )
  expect(stops).toEqual([
    ['tab', 'b'],
    ['tab', 'x'],
  ])
})
