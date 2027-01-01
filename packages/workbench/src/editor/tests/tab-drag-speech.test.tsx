import { act } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import {
  createSubscribable,
  type EditorDocumentAdapter,
  type EditorGroupAdapter,
  type EditorGroupNode,
  type EditorGroupTreeNode,
} from '../../core/index'
import { cleanupMounted, mount } from '../../tests/mount'
import { applyTabPlacement, EditorGroupLayout } from '../groups/index'

afterEach(() => {
  cleanupMounted()
  vi.restoreAllMocks()
})

const documents: EditorDocumentAdapter = {
  getConflict: () => createSubscribable(undefined),
  loadDocument: async (id) => ({ text: id, revision: '1', byteLength: id.length }),
  saveDocument: async () => ({ written: true, nextRevision: '2' }),
}

function group(id: string, names: readonly string[]): EditorGroupNode {
  const tabs = names.map((name) => ({
    id: `id-${name}`,
    documentId: `id-${name}`,
    kind: 'file' as const,
    label: name,
    title: name,
  }))
  return { kind: 'group', id, tabs, selectedTabId: tabs[0]?.id ?? null }
}

const first = group('id-one', ['a.ts', 'b.ts', 'c.ts'])
const single = group('id-one', ['a.ts'])
const split = (left: EditorGroupNode): EditorGroupTreeNode => ({
  kind: 'split',
  id: 'id-split',
  axis: 'horizontal',
  children: [
    { node: left, size: 50 },
    { node: group('id-two', ['x.ts', 'y.ts']), size: 50 },
  ],
})

/** Each group is 400 wide and 400 high: 100-wide tabs on top, then the editor with its edges. */
function rectOf(element: Element): DOMRect {
  const pane = element.closest('[data-wb-editor-group]')
  const left = pane?.getAttribute('data-wb-editor-group') === 'id-two' ? 400 : 0
  const sortable = element.closest('.wb-editor-sortable-tab')
  if (sortable) {
    const index = Array.from(sortable.parentElement!.children).indexOf(sortable)
    return new DOMRect(left + index * 100, 0, 100, 32)
  }
  const edge = element.getAttribute('data-wb-drop-edge')
  if (edge === 'left') return new DOMRect(left, 150, 100, 100)
  if (edge === 'right') return new DOMRect(left + 300, 150, 100, 100)
  if (edge === 'top') return new DOMRect(left + 150, 50, 100, 50)
  if (edge === 'bottom') return new DOMRect(left + 150, 350, 100, 50)
  return pane === element ? new DOMRect(left, 0, 400, 400) : new DOMRect()
}

async function drag(root: EditorGroupTreeNode, name: string, altKey = false) {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return rectOf(this)
  })
  const state = createSubscribable({ activeGroupId: 'id-one', root })
  const placeTab = vi.fn<EditorGroupAdapter['placeTab']>((placement) =>
    state.set(applyTabPlacement(state.getSnapshot(), placement)),
  )
  const groups: EditorGroupAdapter = {
    groups: state,
    placeTab,
    selectTab() {},
    closeTabs() {},
    openDocument() {},
    pinTab() {},
  }
  const host = mount(
    <EditorGroupLayout documents={documents} groups={groups} highlighting={false} />,
  )
  await act(async () => {})
  const source = host.querySelector(`[data-testid="wb-editor-tab-id-${name}"] [role="tab"]`)!
  const start = rectOf(source)
  const pointer = (type: string, clientX: number, clientY: number) =>
    act(async () => {
      const init = { bubbles: true, isPrimary: true, clientX, clientY, altKey }
      source.dispatchEvent(new PointerEvent(type, init))
    })
  const speech = () => document.querySelector('[role="status"][aria-live]')?.textContent
  await pointer('pointerdown', start.x + 50, 16)
  await pointer('pointermove', start.x + 50, 24)
  return { placeTab, speech, pointer }
}

const copy = true
const move = false

test.each([
  ['b.ts', [0, 16], move, 'Drop b.ts before a.ts in group 1.'],
  ['a.ts', [100, 16], move, 'Drop a.ts before c.ts in group 1.'],
  ['a.ts', [200, 16], move, 'Drop a.ts at the end of group 1.'],
  ['a.ts', [200, 16], copy, 'Drop a copy of a.ts before c.ts in group 1.'],
  ['a.ts', [0, 16], copy, 'Drop a copy of a.ts before a.ts in group 1.'],
  ['a.ts', [500, 16], move, 'Drop a.ts before y.ts in group 2.'],
  ['x.ts', [150, 216], move, 'Drop x.ts at the end of group 1.'],
  ['a.ts', [400, 200], move, 'Drop a.ts in a new group to the left of group 2.'],
  ['a.ts', [700, 200], copy, 'Drop a copy of a.ts in a new group to the right of group 2.'],
  ['a.ts', [550, 75], move, 'Drop a.ts in a new group above group 2.'],
  ['a.ts', [550, 375], move, 'Drop a.ts in a new group below group 2.'],
] as const)('dragging %s to %o (copy=%s) says: %s', async (name, [x, y], alt, message) => {
  const f = await drag(split(first), name, alt)
  await f.pointer('pointermove', x + 50, y)
  expect(f.speech()).toBe(message)
  await f.pointer('pointerup', x + 50, y)
  expect(f.speech()).toBe(message.replace('Drop', 'Dropped'))
  expect(f.placeTab).toHaveBeenCalledOnce()
})

test('with one group the speech does not number it', async () => {
  const f = await drag(first, 'a.ts')
  await f.pointer('pointermove', 150, 16)
  expect(f.speech()).toBe('Drop a.ts before c.ts.')
  await f.pointer('pointermove', 350, 200)
  expect(f.speech()).toBe('Drop a.ts in a new group to the right of the current group.')
  await f.pointer('pointermove', 200, 216)
  expect(f.speech()).toBe('Drop a.ts at the end of the current group.')
})

test.each([
  ['its own place', first, 50, 16],
  ['empty space', first, 2000, 2000],
  ['the edge of a group that holds only this tab', single, 350, 200],
] as const)('a drop on %s says that nothing changes', async (_, root, x, y) => {
  const f = await drag(root, 'a.ts')
  await f.pointer('pointermove', x, y)
  expect(f.speech()).toBe('Dragging a.ts. Dropping it here changes nothing.')
  await f.pointer('pointerup', x, y)
  expect(f.speech()).toBe('a.ts stays where it was.')
})

test('a cancelled drag says that the tab stays', async () => {
  const f = await drag(first, 'a.ts')
  await f.pointer('pointermove', 150, 16)
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', bubbles: true }))
  })
  expect(f.speech()).toBe('Drag cancelled. a.ts stays where it was.')
  expect(f.placeTab).not.toHaveBeenCalled()
})
