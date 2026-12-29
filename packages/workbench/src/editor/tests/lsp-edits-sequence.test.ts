import { expect, test } from 'vitest'
import {
  createEditorBufferSession,
  resolveSelection,
  SelectionAffinity,
} from '@singapore-editor/core'
import { applyWorkspaceEdit } from '../lsp/edits'
import { change, fixture, main, original, replace, version } from './lsp-edits-fixture'

test('multiple versioned steps on one file share a single undo entry and keep a reversed selection', async () => {
  const f = await fixture()
  const { buffer } = f.session
  const point = buffer.getDocumentSyncPoint()
  const other = createEditorBufferSession(buffer)
  other.setSelection(4)
  f.session.setSelections([
    { anchor: 1, affinity: SelectionAffinity.before },
    { anchor: 9, head: 6 },
  ])
  const request = f.request([change(main, 0, version), change(main, 10, version + 1)])
  expect((await applyWorkspaceEdit(request, f.host)).status).toBe('applied')
  const selected = (index: number) =>
    resolveSelection(f.session.getSnapshot(), f.session.getSelections().selections[index]!)
  const changes = buffer.changesSinceDocumentSyncPoint(point, request.logicalRevisionScope)
  expect(changes?.logicalRevisionCount).toBe(2)
  expect(buffer.changesSinceDocumentSyncPoint(point, null)?.logicalRevisionCount).toBe(1)
  expect(f.session.materializeFullText()).toBe('renamed + renamed')
  expect(selected(0)).toMatchObject({ headOffset: 1, affinity: SelectionAffinity.before })
  expect(selected(1)).toMatchObject({ anchorOffset: 17, headOffset: 10 })
  const caret = resolveSelection(other.getSnapshot(), other.getSelections().selections[0]!)
  expect(caret.headOffset).toBe(8)
  f.session.undo()
  expect(selected(1)).toMatchObject({ anchorOffset: 9, headOffset: 6 })
  expect(f.session.materializeFullText()).toBe(original)
  expect(f.session.canUndo()).toBe(false)
})

test('empty and identical steps keep their version, restoring the original text advances twice', async () => {
  const f = await fixture()
  const { buffer } = f.session
  const point = buffer.getDocumentSyncPoint()
  const first = change(main, 0, version)
  const same = { ...first, edits: [replace(0, 3, 'old')] }
  const empty = { ...first, edits: [] }
  const unchanged = f.request([empty, same])
  expect((await applyWorkspaceEdit(unchanged, f.host)).status).toBe('applied')
  expect(buffer.getDocumentSyncPoint()).toBe(point)

  const restore = { ...first, version: version + 1, edits: [replace(0, 7, 'old')] }
  const request = f.request([same, first, restore, { ...same, version: version + 2 }])
  expect((await applyWorkspaceEdit(request, f.host)).status).toBe('applied')
  const changes = buffer.changesSinceDocumentSyncPoint(point, request.logicalRevisionScope)
  expect(changes).toMatchObject({ logicalRevisionCount: 2, edits: [] })
  expect(buffer.changesSinceDocumentSyncPoint(point, null)?.logicalRevisionCount).toBe(0)
  expect(buffer.materializeFullText()).toBe(original)
  expect(f.session.canUndo()).toBe(false)
  expect(f.docs.dirty.getSnapshot().size).toBe(0)
  expect(f.changed).toEqual([])
})

test('a long edit sequence keeps other views anchored in the gaps and undoes in one step', async () => {
  const f = await fixture()
  const other = createEditorBufferSession(f.session.buffer)
  other.setSelection(4)
  const point = f.session.buffer.getDocumentSyncPoint()
  const operations = Array.from({ length: 150 }, (_, index) => {
    const name = index % 2 === 0 ? 'foo' : 'bar'
    return {
      ...change(main, 0, version + index),
      edits: [replace(0, 3, name), replace(6, 9, name)],
    }
  })
  const request = f.request(operations)
  expect((await applyWorkspaceEdit(request, f.host)).status).toBe('applied')
  const changes = f.session.buffer.changesSinceDocumentSyncPoint(
    point,
    request.logicalRevisionScope,
  )
  expect(changes?.logicalRevisionCount).toBe(operations.length)
  expect(f.session.materializeFullText()).toBe('bar + bar')
  const caret = resolveSelection(other.getSnapshot(), other.getSelections().selections[0]!)
  expect(caret.headOffset).toBe(4)
  f.session.undo()
  expect(f.session.materializeFullText()).toBe(original)
  expect(f.session.canUndo()).toBe(false)
})

test('unsorted adjacent ranges share a snapshot, including an insertion at a replacement start', async () => {
  const f = await fixture()
  const first = change(main, 0, version)
  const edits = [
    replace(6, 9, 'variable'),
    replace(3, 6, '-'),
    replace(0, 3, 'x'),
    replace(6, 6, '>'),
  ]
  const request = f.request([{ ...first, edits }])
  expect((await applyWorkspaceEdit(request, f.host)).status).toBe('applied')
  expect(f.session.materializeFullText()).toBe('x->variable')
  f.session.undo()
  expect(f.session.materializeFullText()).toBe(original)
})

test('each step uses the updated UTF-16 lines, normalized breaks and whole surrogate pairs', async () => {
  const text = 'alpha\n😀old\n'
  const f = await fixture(text)
  const request = f.request([
    { ...change(main), edits: [replace(2, 5, 'new\r\n😀old', 1)] },
    { ...change(main, 0, version + 1), edits: [replace(1, 2, 'x\r\ny\u2028z', 2)] },
  ])
  expect((await applyWorkspaceEdit(request, f.host)).status).toBe('applied')
  expect(f.session.materializeFullText()).toBe('alpha\n😀new\nx\ny\nzold\n')
  f.session.undo()
  expect(f.session.materializeFullText()).toBe(text)
})

test('surrogate repairs only merge compatible changes that need no confirmation', async () => {
  const f = await fixture('😀')
  function request(annotationId: string, needsConfirmation = false) {
    const edits = [
      { ...replace(0, 1, 'A'), annotationId: 'first' },
      { ...replace(1, 1, 'I'), annotationId },
    ]
    const input = f.request([{ ...change(main), edits }])
    const annotations = new Map([
      ['first', { label: 'Replace', needsConfirmation }],
      ['second', { label: 'Insert', needsConfirmation: false }],
    ])
    return { ...input, plan: { ...input.plan, annotations } }
  }
  expect((await applyWorkspaceEdit(request('second'), f.host)).status).toBe('failed')
  expect((await applyWorkspaceEdit(request('first', true), f.host)).status).toBe('failed')
  expect(f.docs.dirty.getSnapshot().size).toBe(0)
  expect((await applyWorkspaceEdit(request('first'), f.host)).status).toBe('applied')
  expect(f.session.materializeFullText()).toBe('AI')
})
