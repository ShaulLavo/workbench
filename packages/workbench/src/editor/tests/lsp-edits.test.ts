import { expect, test } from 'vitest'
import { createEditorBufferSession, resolveSelection } from '@singapore-editor/core'
import type { WorkspaceEditOperation } from '@singapore-editor/lsp'
import { applyWorkspaceEdit } from '../lsp/edits'
import { getDocumentDraft, persistDocumentDraft } from '../utils/draft-store'
import {
  change,
  documentUri,
  fixture,
  lib,
  main,
  original,
  replace,
  version,
} from './lsp-edits-fixture'

test('rename maps selections, dirties retained drafts and leaves both disk copies untouched', async () => {
  const f = await fixture()
  const { session, docs, workspace } = f
  session.setSelection(4)
  const stop = session.buffer.subscribe(() => f.abort.abort())
  const op = change(main, 0, version)
  const next = change(main, 6, version)
  const request = f.request([{ ...op, edits: op.edits.concat(next.edits) }, change(lib)])
  expect(getDocumentDraft(docs.adapter, lib)).toBeUndefined()
  expect(await applyWorkspaceEdit(request, f.host)).toEqual({ status: 'applied' })
  stop()
  const hidden = getDocumentDraft(docs.adapter, lib)!
  expect(f.changed).toEqual([main, lib])
  expect(docs.dirty.getSnapshot()).toEqual(new Set([main, lib]))
  expect(session.materializeFullText()).toBe('renamed + renamed')
  expect(hidden.buffer.materializeFullText()).toBe('renamed')
  expect(docs.adapter.saveDocument).not.toHaveBeenCalled()
  expect((await workspace.read(main))?.text).toBe(original)
  expect((await workspace.read(lib))?.text).toBe('old')
  const caret = () =>
    resolveSelection(session.getSnapshot(), session.getSelections().selections[0]!).headOffset
  expect(caret()).toBe(8)
  session.undo()
  expect(caret()).toBe(4)
  expect(session.materializeFullText()).toBe(original)
  hidden.buffer.undo()
  expect(hidden.buffer.materializeFullText()).toBe('old')
  expect(docs.dirty.getSnapshot().size).toBe(0)
})

test('uses synchronized live text and indexed unsaved hidden drafts', async () => {
  const f = await fixture()
  const libSession = createEditorBufferSession((await f.open(lib)).buffer)
  f.session.setSelection(original.length)
  f.session.applyText('!')
  libSession.setSelection(3)
  libSession.applyText('!')
  f.index.set(lib, 'old!')
  expect((await applyWorkspaceEdit(f.request(), f.host)).status).toBe('applied')
  expect(f.session.materializeFullText()).toBe('renamed + old!')
  expect(libSession.materializeFullText()).toBe('renamed!')
  libSession.undo()
  expect(libSession.materializeFullText()).toBe('old!')
  expect((await f.workspace.read(lib))?.text).toBe('old')
})

test('rejects invalid or stale operations before changing any file', async () => {
  const f = await fixture()
  const op = change(lib)
  f.index.set('node_modules/pkg/index.d.ts', 'old')
  const invalid: WorkspaceEditOperation[] = [
    { ...op, edits: op.edits.concat(op.edits) },
    { ...op, edits: [replace(0, 1, '\0')] },
    { ...op, edits: [replace(0, 1, '\ud800')] },
    { ...op, edits: [replace(-1, 1, 'x')] },
    { ...op, edits: [replace(0.5, 1, 'x')] },
    { ...op, edits: [replace(0, 0, 'x', 1)] },
    { ...op, edits: [replace(2, 1, 'x')] },
    { ...op, edits: [replace(0, 2, 'x'), replace(1, 3, 'y')] },
    { ...op, edits: [replace(1, 1, 'x'), replace(1, 1, 'y')] },
    change(lib, 30),
    { ...op, uri: 'file:///outside/lib.ts' },
    change('node_modules/pkg/index.d.ts'),
    change('absent.ts'),
    change(lib, 0, version),
    change(main, 0, version),
    change(main, 0, version + 2),
    { kind: 'delete', uri: documentUri(lib), recursive: false, ignoreIfNotExists: false },
  ]
  for (const operation of invalid) {
    const request = f.request([change(main, 0, version), operation])
    expect((await applyWorkspaceEdit(request, f.host)).status).toBe('failed')
  }
  const stale = { ...f.request(), originVersion: version - 1 }
  expect((await applyWorkspaceEdit(stale, f.host)).status).toBe('failed')
  const overflow = f.request([change(main)], Number.MAX_SAFE_INTEGER)
  expect((await applyWorkspaceEdit(overflow, f.host)).status).toBe('failed')
  f.index.set(lib, 'another value')
  expect((await applyWorkspaceEdit(f.request(), f.host)).status).toBe('failed')
  expect(f.session.canUndo()).toBe(false)
  expect(f.docs.dirty.getSnapshot().size).toBe(0)
  expect(f.changed).toEqual([])
})

test('typing during a hidden file load invalidates even an unversioned operation', async () => {
  const f = await fixture()
  const read = f.workspace.read
  f.session.setSelection(0)
  f.workspace.read = async (path) => {
    if (path === lib) f.session.applyText('!')
    return read(path)
  }
  const request = f.request([change(main), change(lib)])
  expect((await applyWorkspaceEdit(request, f.host)).status).toBe('failed')
  expect(f.session.materializeFullText()).toBe('!' + original)
  expect((await f.open(lib)).buffer.materializeFullText()).toBe('old')
  expect(f.changed).toEqual([])
})

test('a new source view or a revoked permission during disk checks invalidates the group', async () => {
  const f = await fixture()
  const draft = await f.open(main)
  const other = createEditorBufferSession(f.session.buffer)
  let shown = f.session
  const host = { ...f.host, session: (path: string) => (path === main ? shown : undefined) }
  const read = f.workspace.read
  f.workspace.read = async (path) => {
    if (path === lib) shown = other
    return read(path)
  }
  expect((await applyWorkspaceEdit(f.request(), host)).status).toBe('failed')
  f.workspace.read = async (path) => {
    if (path === lib) draft.readOnly = true
    return read(path)
  }
  expect((await applyWorkspaceEdit(f.request(), f.host)).status).toBe('failed')
  expect(f.session.canUndo()).toBe(false)
  expect(f.docs.dirty.getSnapshot().size).toBe(0)
  expect(f.changed).toEqual([])
})

test('missing, read-only, resolving and saving drafts block all edits', async () => {
  const f = await fixture()
  const draft = await f.open(lib)
  for (const key of ['readOnly', 'missing', 'resolvingConflict'] as const) {
    draft[key] = true
    expect((await applyWorkspaceEdit(f.request(), f.host)).status).toBe('failed')
    draft[key] = false
  }
  draft.conflict = { documentId: lib, diskText: 'disk', diskRevision: 'other' }
  expect((await applyWorkspaceEdit(f.request(), f.host)).status).toBe('failed')
  draft.conflict = undefined
  createEditorBufferSession(draft.buffer).applyText('!')
  f.index.set(lib, 'old!')
  const pending = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  f.docs.adapter.saveDocument = async () => {
    started.resolve()
    await pending.promise
    return { written: true, nextRevision: 'saved' }
  }
  const saving = persistDocumentDraft(f.docs.adapter, lib)
  try {
    await started.promise
    expect((await applyWorkspaceEdit(f.request(), f.host)).status).toBe('failed')
    expect(f.session.canUndo()).toBe(false)
  } finally {
    pending.resolve()
    await saving
  }
})

test('a refused last buffer preserves earlier text, selections and both history branches', async () => {
  const f = await fixture()
  const { session } = f
  session.setSelection(original.length)
  session.applyText('!')
  session.breakTypingRun()
  session.applyText('?')
  session.undo()
  session.setSelection(9, 6)
  const before = session.buffer.getDocumentSyncPoint()
  const selection = session.getSelections()
  const { buffer } = await f.open(lib)
  let called = false
  const author = buffer.setEditAuthor((snapshot) => {
    called = true
    return snapshot
  })
  try {
    expect((await applyWorkspaceEdit(f.request(), f.host)).status).toBe('failed')
  } finally {
    author.dispose()
  }
  expect(called).toBe(false)
  expect(f.changed).toEqual([])
  expect(buffer.materializeFullText()).toBe('old')
  expect(session.buffer.getDocumentSyncPoint()).toBe(before)
  expect(session.getSelections()).toBe(selection)
  expect(session.materializeFullText()).toBe(original + '!')
  expect(f.docs.dirty.getSnapshot()).toEqual(new Set([main]))
  session.redo()
  expect(session.materializeFullText()).toBe(original + '!?')
  session.undo()
  session.undo()
  expect(session.materializeFullText()).toBe(original)
  expect(f.docs.dirty.getSnapshot().size).toBe(0)
})

test('the first listener sees all commits and can make a separate edit to a sibling', async () => {
  const f = await fixture()
  const session = createEditorBufferSession((await f.open(lib)).buffer)
  const observed: string[] = []
  const stop = f.session.buffer.subscribe(() => {
    observed.push(f.session.materializeFullText(), session.materializeFullText())
    session.setSelection(0)
    session.applyText('!')
    f.abort.abort()
  })
  expect((await applyWorkspaceEdit(f.request(), f.host)).status).toBe('applied')
  stop()
  expect(observed).toEqual(['renamed + old', 'renamed'])
  expect(f.changed).toEqual([main, lib])
  expect(session.materializeFullText()).toBe('!renamed')
  session.undo()
  expect(session.materializeFullText()).toBe('renamed')
  session.undo()
  expect(session.materializeFullText()).toBe('old')
})

test('an edit undone during the disk check still invalidates a hidden target', async () => {
  const f = await fixture()
  const session = createEditorBufferSession((await f.open(lib)).buffer)
  const read = f.workspace.read
  f.workspace.read = async (path) => {
    if (path !== lib) return read(path)
    session.applyText('!')
    session.undo()
    return read(path)
  }
  expect((await applyWorkspaceEdit(f.request(), f.host)).status).toBe('failed')
  expect(f.session.materializeFullText()).toBe(original)
  expect(f.session.canUndo()).toBe(false)
  expect(session.materializeFullText()).toBe('old')
  expect(session.canRedo()).toBe(true)
  expect(f.docs.dirty.getSnapshot().size).toBe(0)
  expect(f.changed).toEqual([])
})

test('an action that only affects a hidden draft still requires a current origin', async () => {
  const f = await fixture()
  const request = f.request([change(lib)])
  const other = createEditorBufferSession((await f.open(lib)).buffer)
  const wrongView = { ...f.host, session: () => other }
  expect((await applyWorkspaceEdit(request, wrongView)).status).toBe('failed')
  const stale = { ...request, guard: { ...request.guard, isCurrent: () => false } }
  expect((await applyWorkspaceEdit(stale, f.host)).status).toBe('failed')
  expect(f.docs.dirty.getSnapshot().size).toBe(0)
  expect((await applyWorkspaceEdit(request, f.host)).status).toBe('applied')
  expect(f.changed).toEqual([lib])
  expect(other.materializeFullText()).toBe('renamed')
  expect(f.session.canUndo()).toBe(false)
})

test('the origin is checked by the group even if the language service has not noticed typing', async () => {
  const f = await fixture()
  const request = f.request([change(lib)])
  const guard = { ...request.guard, isCurrent: () => true }
  const read = f.workspace.read
  f.workspace.read = async (path) => {
    if (path === lib) f.session.applyText('!')
    return read(path)
  }
  expect((await applyWorkspaceEdit({ ...request, guard }, f.host)).status).toBe('failed')
  expect(f.session.materializeFullText()).toBe(original + '!')
  expect((await f.open(lib)).buffer.materializeFullText()).toBe('old')
  expect(f.changed).toEqual([])
})

test('cancellation during the last read prevents any draft changes', async () => {
  const f = await fixture()
  const read = f.workspace.read
  f.workspace.read = async (path) => {
    if (path === lib) f.abort.abort()
    return read(path)
  }
  expect((await applyWorkspaceEdit(f.request(), f.host)).status).toBe('cancelled')
  expect(f.session.canUndo()).toBe(false)
  expect(f.docs.dirty.getSnapshot().size).toBe(0)
  expect(f.changed).toEqual([])
})

test('a changed project during a hidden read prevents the entire edit', async () => {
  const f = await fixture()
  let current = true
  const read = f.workspace.read
  f.workspace.read = async (path) => {
    current = false
    return read(path)
  }
  const host = { ...f.host, current: () => current }
  expect((await applyWorkspaceEdit(f.request(), host)).status).toBe('cancelled')
  expect(current).toBe(false)
  expect(f.docs.dirty.getSnapshot().size).toBe(0)
  expect(f.changed).toEqual([])
})

test('a retained caller changed on disk before its watch event prevents rename', async () => {
  const f = await fixture()
  await f.open(lib)
  const read = f.workspace.read
  f.workspace.read = async (path) => {
    if (path === lib) return { text: 'different', byteLength: 9, revision: 'updated' }
    return read(path)
  }
  expect((await applyWorkspaceEdit(f.request(), f.host)).status).toBe('failed')
  expect(f.session.materializeFullText()).toBe(original)
  expect((await f.open(lib)).buffer.materializeFullText()).toBe('old')
  expect(f.docs.dirty.getSnapshot().size).toBe(0)
  expect(f.changed).toEqual([])
})

test('the edit stays applied when revealing the drafts fails', async () => {
  const f = await fixture()
  const failure = new Error('The target pane closed')
  const host = {
    ...f.host,
    changed() {
      throw failure
    },
  }
  expect(await applyWorkspaceEdit(f.request(), host)).toEqual({ status: 'applied' })
  expect(f.docs.error).toHaveBeenCalledExactlyOnceWith(failure)
  expect(f.session.materializeFullText()).toBe('renamed + old')
  expect((await f.open(lib)).buffer.materializeFullText()).toBe('renamed')
  expect(f.docs.adapter.saveDocument).not.toHaveBeenCalled()
})

test('a target that stops being editable during loading blocks the entire group', async () => {
  const f = await fixture()
  const { read } = f.workspace
  f.workspace.read = async (path) => {
    if (path === lib) f.host.path = (uri) => (uri === documentUri(main) ? main : undefined)
    return read(path)
  }
  expect((await applyWorkspaceEdit(f.request(), f.host)).status).toBe('failed')
  expect(f.docs.dirty.getSnapshot().size).toBe(0)
  expect(f.session.canUndo()).toBe(false)
  expect(f.changed).toEqual([])
})
