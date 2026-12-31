import { expect, test, vi } from 'vitest'
import type { EditorGroupsSnapshot, EditorTabDescriptor, TabPlacement } from '../../core/index'

function snapshot(...ids: string[]): EditorGroupsSnapshot {
  const tabs = ids.map((id): EditorTabDescriptor => ({
    id,
    documentId: id,
    kind: 'file',
    path: id,
    title: id,
    label: id,
  }))
  return {
    activeGroupId: 'main',
    root: { kind: 'group', id: 'main', tabs, selectedTabId: ids[0]! },
  }
}

function splitRight(tabId: string): TabPlacement {
  return { tabId, mode: 'move', target: { kind: 'edge', groupId: 'main', edge: 'right' } }
}

async function freshPlacement() {
  vi.resetModules()
  return import('../groups/model')
}

test('splitting a restored layout gives each panel a distinct id and moves a tab only once', async () => {
  const session = await freshPlacement()
  const saved = session.applyTabPlacement(snapshot('a', 'b', 'c'), splitRight('b'))
  const { applyTabPlacement, listGroupNodes } = await freshPlacement()
  const next = applyTabPlacement(saved, splitRight('c'))
  const moved = applyTabPlacement(next, {
    tabId: 'a',
    mode: 'move',
    target: { kind: 'group', groupId: next.activeGroupId },
  })
  expect(listGroupNodes(moved.root).map((g) => g.tabs.map((t) => t.id))).toEqual([
    ['c', 'a'],
    ['b'],
  ])
  expect(next.activeGroupId).not.toBe(saved.activeGroupId)
  if (next.root.kind !== 'split') throw new Error('Expected the original split')
  expect(next.root.children[0].node.id).not.toBe(next.root.id)
})

test('copying a file keeps an existing tab whose path looks like a copy id', async () => {
  const { applyTabPlacement, listGroupNodes } = await freshPlacement()
  const next = applyTabPlacement(snapshot('README', 'README-copy-1', 'notes'), {
    tabId: 'README',
    mode: 'copy',
    target: { kind: 'group', groupId: 'main' },
  })
  const tabs = listGroupNodes(next.root)[0]!.tabs
  expect(tabs.map((tab) => tab.documentId)).toEqual(['README', 'README-copy-1', 'notes', 'README'])
  expect(new Set(tabs.map((tab) => tab.id)).size).toBe(4)
})

test('copy ids also avoid tabs in other groups', async () => {
  const { applyTabPlacement, listGroupNodes } = await freshPlacement()
  const split = applyTabPlacement(snapshot('file', 'file-copy-1'), splitRight('file-copy-1'), {
    createGroupId: () => 'other',
    createSplitId: () => 'split',
  })
  const next = applyTabPlacement(split, {
    tabId: 'file',
    mode: 'copy',
    target: { kind: 'group', groupId: 'main' },
  })
  const ids = listGroupNodes(next.root).flatMap((g) => g.tabs.map((tab) => tab.id))
  expect(new Set(ids).size).toBe(3)
})
