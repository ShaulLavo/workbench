import { expect, onTestFinished, test, vi } from 'vitest'
import { createEditorBufferSession } from '@singapore-editor/core'
import { createSubscribable, type DocumentConflict, type EditorDocumentAdapter } from '../../core'
import {
  discardDocumentDraft,
  getDirtyDocumentSnapshots,
  isDraftEntryDirty,
  lockDocumentPaths,
  persistDocumentDraft,
  resolveDocumentConflict,
  seedDocumentDraft,
  syncDocumentDraftFromDisk,
  subscribeDocumentDraft,
} from '../utils/draft-store'

const path = 'src/code.ts'
const replacement = [{ from: 0, to: 4, text: 'MINE' }]

function setup() {
  const conflict = createSubscribable<DocumentConflict | undefined>(undefined)
  const prepareSave = vi.fn<NonNullable<EditorDocumentAdapter['prepareSave']>>(
    async () => replacement,
  )
  const saveDocument = vi.fn<EditorDocumentAdapter['saveDocument']>(async () => ({
    written: true,
    nextRevision: 'published',
  }))
  const adapter: EditorDocumentAdapter = {
    getConflict: () => conflict,
    loadDocument: async () => ({ text: 'other', revision: 'disk', byteLength: 5 }),
    prepareSave,
    saveDocument,
  }
  // An attached editor retains its draft between saves.
  const detach = subscribeDocumentDraft(adapter, path, () => {})
  onTestFinished(() => {
    detach()
    discardDocumentDraft(adapter, draft.documentId)
  })
  const draft = seedDocumentDraft(adapter, path, { text: '', revision: 'start', byteLength: 0 })
  const view = createEditorBufferSession(draft.buffer)
  view.applyText('mine')
  const notify = (revision: string) =>
    conflict.set({ documentId: path, diskRevision: revision, diskText: 'other' })
  return { adapter, draft, view, prepareSave, saveDocument, notify }
}

function hold() {
  const state = setup()
  const start = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  state.prepareSave.mockImplementationOnce(async () => {
    start.resolve()
    await resume.promise
    return replacement
  })
  return { ...state, start, resume }
}

test('the prepared checkpoint saves once and undo separates formatting from typing', async () => {
  const { adapter, draft, view, prepareSave, saveDocument } = setup()
  expect(await persistDocumentDraft(adapter, path)).toEqual({ status: 'saved' })
  expect(prepareSave).toHaveBeenCalledWith(path, 'mine')
  expect(saveDocument).toHaveBeenCalledExactlyOnceWith(path, 'MINE', 'start')
  expect(draft.diskBaselineText).toBe('MINE')
  expect(isDraftEntryDirty(draft)).toBe(false)
  view.undo()
  expect(view.materializeFullText()).toBe('mine')
  expect(isDraftEntryDirty(draft)).toBe(true)
  view.undo()
  expect(view.materializeFullText()).toBe('')
})

test('a failed preparation is retryable and an explicit bypass leaves text untouched', async () => {
  const { adapter, draft, view, prepareSave, saveDocument } = setup()
  prepareSave.mockRejectedValueOnce(new Error('Invalid source'))
  expect(await persistDocumentDraft(adapter, path)).toEqual({ status: 'failed' })
  expect(draft.error?.message).toBe('Invalid source')
  expect(view.materializeFullText()).toBe('mine')
  expect(saveDocument).not.toHaveBeenCalled()
  expect(await persistDocumentDraft(adapter, path, { skipPreparation: true })).toEqual({
    status: 'saved',
  })
  expect(prepareSave).toHaveBeenCalledTimes(1)
  expect(saveDocument).toHaveBeenCalledWith(path, 'mine', 'start')
  expect(draft.error).toBeUndefined()
  expect(await persistDocumentDraft(adapter, path)).toEqual({ status: 'saved' })
  expect(saveDocument).toHaveBeenLastCalledWith(path, 'MINE', 'published')
})

test('recreating a missing file and keeping mine respect the selected disk revision', async () => {
  const { adapter, draft, notify, saveDocument, prepareSave } = setup()
  syncDocumentDraftFromDisk(adapter, path, undefined)
  expect(await persistDocumentDraft(adapter, path, { autosave: true })).toEqual({
    status: 'skipped',
  })
  expect(prepareSave).not.toHaveBeenCalled()
  await persistDocumentDraft(adapter, path)
  expect(saveDocument).toHaveBeenCalledExactlyOnceWith(path, 'MINE', undefined)
  notify('newer')
  prepareSave.mockResolvedValueOnce([{ from: 4, to: 4, text: '!' }])
  await resolveDocumentConflict(adapter, path, draft.conflict!, 'keep-mine')
  expect(saveDocument).toHaveBeenLastCalledWith(path, 'MINE!', 'newer')
  notify('disk')
  await resolveDocumentConflict(adapter, path, draft.conflict!, 'take-theirs')
  expect(prepareSave).toHaveBeenCalledTimes(2)
  expect(draft.buffer.materializeFullText()).toBe('other')
})

test('preparation sees the post-lock name and revision', async () => {
  const { adapter, prepareSave, saveDocument } = setup()
  const next = 'src/code.js'
  const lock = await lockDocumentPaths(adapter, [path, next])
  const queued = persistDocumentDraft(adapter, path)
  lock.commitRename(path, next, new Map([[next, { kind: 'unchanged', revision: 'renamed' }]]))
  lock.release()
  expect(await queued).toEqual({ status: 'saved', documentId: next })
  expect(prepareSave).toHaveBeenCalledExactlyOnceWith(next, 'mine')
  expect(saveDocument).toHaveBeenCalledExactlyOnceWith(next, 'MINE', 'renamed')
})

test('a change undone while waiting in the path queue still invalidates the request', async () => {
  const { adapter, prepareSave, view, saveDocument } = setup()
  const lock = await lockDocumentPaths(adapter, [path])
  const queued = persistDocumentDraft(adapter, path)
  view.breakTypingRun()
  view.applyText('!')
  view.undo()
  lock.release()
  expect(await queued).toEqual({ status: 'skipped' })
  expect(prepareSave).not.toHaveBeenCalled()
  expect(saveDocument).not.toHaveBeenCalled()
})

test('editing, loss of write access or disposal cancels a pending reply', async () => {
  for (const cancel of [
    (state: ReturnType<typeof hold>) => state.view.applyText('!'),
    (state: ReturnType<typeof hold>) => {
      state.draft.readOnly = true
    },
    (state: ReturnType<typeof hold>) => {
      state.draft.revision = 'new'
    },
    (state: ReturnType<typeof hold>) => discardDocumentDraft(state.adapter, path),
  ]) {
    const state = hold()
    const pending = persistDocumentDraft(state.adapter, path)
    await state.start.promise
    cancel(state)
    state.resume.resolve()
    expect(await pending).toEqual({ status: 'skipped' })
    expect(state.saveDocument).not.toHaveBeenCalled()
  }
})

test('the live guard can veto preparation and a replaced conflict cancels Keep mine', async () => {
  const { adapter, saveDocument, view, start, resume } = hold()
  let allowed = true
  const guarded = persistDocumentDraft(adapter, path, { canWrite: () => allowed })
  await start.promise
  allowed = false
  resume.resolve()
  expect(await guarded).toEqual({ status: 'skipped' })
  expect(view.materializeFullText()).toBe('mine')
  expect(saveDocument).not.toHaveBeenCalled()

  const state = hold()
  state.notify('one')
  const request = resolveDocumentConflict(state.adapter, path, state.draft.conflict!, 'keep-mine')
  await state.start.promise
  state.notify('two')
  state.resume.resolve()
  expect(await request).toEqual({ status: 'skipped' })
  expect(state.draft.conflict?.diskRevision).toBe('two')
  expect(state.saveDocument).not.toHaveBeenCalled()
})

test('new typing during the write remains recoverable against the formatted baseline', async () => {
  const { adapter, view, saveDocument } = setup()
  const start = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  saveDocument.mockImplementationOnce(async () => {
    start.resolve()
    await release.promise
    return { written: true, nextRevision: 'saved' }
  })
  const pending = persistDocumentDraft(adapter, path)
  await start.promise
  view.setSelection(4)
  view.applyText('!')
  release.resolve()
  expect(await pending).toEqual({ status: 'saved' })
  expect(getDirtyDocumentSnapshots(adapter)).toMatchObject([
    { text: 'MINE!', baseText: 'MINE', baseRevision: 'saved' },
  ])
})

test('a synchronous subscriber can revoke permission before the prepared checkpoint writes', async () => {
  const { adapter, saveDocument, view } = setup()
  let available = true
  const stop = subscribeDocumentDraft(adapter, path, () => {
    if (view.materializeFullText() === 'MINE') available = false
  })
  onTestFinished(stop)
  const outcome = await persistDocumentDraft(adapter, path, { canWrite: () => available })
  expect(available).toBe(false)
  expect(outcome.status).toBe('skipped')
  expect(saveDocument).not.toHaveBeenCalled()
  expect(view.isDirty()).toBe(true)
})

test('a stale error cannot replace the status of newer edits', async () => {
  const { adapter, draft, saveDocument, view, start, resume } = hold()
  const pending = persistDocumentDraft(adapter, path)
  await start.promise
  view.applyText('!')
  resume.reject(new Error('Stale result'))
  expect(await pending).toEqual({ status: 'skipped' })
  expect(draft.error).toBeUndefined()
  expect(view.materializeFullText()).toBe('mine!')
  expect(saveDocument).not.toHaveBeenCalled()
})

test('a stale rejection cannot become an empty successful preparation when the guard reopens', async () => {
  const { adapter, prepareSave, saveDocument } = setup()
  const work = Promise.withResolvers<typeof replacement>()
  const started = Promise.withResolvers<void>()
  prepareSave.mockImplementationOnce(() => {
    started.resolve()
    return work.promise
  })
  let allowed = true
  const pending = persistDocumentDraft(adapter, path, { canWrite: () => allowed })
  await started.promise
  allowed = false
  work.reject(new Error('No edits available'))
  queueMicrotask(() => {
    allowed = true
  })
  expect(await pending).toEqual({ status: 'skipped' })
  expect(saveDocument).not.toHaveBeenCalled()
})

test('a clean draft evicted by a queued rename cannot write with preparation bypassed', async () => {
  const { adapter, saveDocument } = setup()
  const target = 'dest.ts'
  seedDocumentDraft(adapter, target, { text: 'old', revision: 'target', byteLength: 3 })
  const lock = await lockDocumentPaths(adapter, [path, target])
  const pending = persistDocumentDraft(adapter, target, { skipPreparation: true })
  lock.commitRename(path, target, new Map([[target, { kind: 'unchanged', revision: 'renamed' }]]))
  lock.release()
  expect(await pending).toEqual({ status: 'skipped' })
  expect(saveDocument).not.toHaveBeenCalled()
})

test('a synchronous edit followed by undo invalidates a formatter result even at the same snapshot', async () => {
  const { adapter, view, saveDocument } = setup()
  const stop = subscribeDocumentDraft(adapter, path, () => {
    if (view.materializeFullText() !== 'MINE') return
    stop()
    view.setSelection(4)
    view.applyText('!')
    view.undo()
  })
  onTestFinished(stop)
  expect(await persistDocumentDraft(adapter, path)).toEqual({ status: 'skipped' })
  expect(view.materializeFullText()).toBe('MINE')
  expect(saveDocument).not.toHaveBeenCalled()
})

test('undo restores the latest caret of the initiating pane', async () => {
  const { adapter, view, prepareSave } = setup()
  prepareSave.mockResolvedValueOnce([{ from: 4, to: 4, text: '\n' }])
  view.setSelection(2)
  await persistDocumentDraft(adapter, path, { session: view })
  expect(view.materializeFullText()).toBe('mine\n')
  view.undo()
  view.applyText('!')
  expect(view.materializeFullText()).toBe('mi!ne')
})

test('bypassing preparation cannot save newer typing while a path is locked', async () => {
  const { adapter, view, saveDocument, prepareSave } = setup()
  const lock = await lockDocumentPaths(adapter, [path])
  const save = persistDocumentDraft(adapter, path, { skipPreparation: true })
  view.applyText('!')
  lock.release()
  expect(await save).toEqual({ status: 'skipped' })
  expect(saveDocument).not.toHaveBeenCalled()
  expect(prepareSave).not.toHaveBeenCalled()
  expect(view.materializeFullText()).toBe('mine!')
})

test.each(['save', 'keep-mine'])(
  'a queued %s without a preparation hook cannot write later typing',
  async (action) => {
    const { adapter, draft, view, saveDocument, notify } = setup()
    delete adapter.prepareSave
    if (action === 'keep-mine') notify('changed')
    const lock = await lockDocumentPaths(adapter, [path])
    const queued =
      action === 'keep-mine'
        ? resolveDocumentConflict(adapter, path, draft.conflict!, 'keep-mine')
        : persistDocumentDraft(adapter, path)
    view.setSelection(4)
    view.applyText('!')
    lock.release()
    expect(await queued).toEqual({ status: 'skipped' })
    expect(saveDocument).not.toHaveBeenCalled()
    expect(getDirtyDocumentSnapshots(adapter)).toMatchObject([{ text: 'mine!' }])
    expect(Boolean(draft.conflict)).toBe(action === 'keep-mine')
  },
)

test('a save waiting behind a write does not include the next edit', async () => {
  const { adapter, view, saveDocument } = setup()
  delete adapter.prepareSave
  const writing = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  saveDocument.mockImplementationOnce(async () => {
    writing.resolve()
    await finish.promise
    return { written: true, nextRevision: 'written' }
  })
  const first = persistDocumentDraft(adapter, path)
  await writing.promise
  view.applyText('2')
  const second = persistDocumentDraft(adapter, path)
  view.applyText('3')
  finish.resolve()
  expect(await first).toEqual({ status: 'saved' })
  expect(await second).toEqual({ status: 'skipped' })
  expect(saveDocument).toHaveBeenCalledExactlyOnceWith(path, 'mine', 'start')
  expect(getDirtyDocumentSnapshots(adapter)).toMatchObject([{ text: 'mine23', baseText: 'mine' }])
})
