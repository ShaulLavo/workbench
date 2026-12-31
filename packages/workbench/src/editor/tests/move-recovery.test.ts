import { createEditorBufferSession } from '@singapore-editor/core'
import { expect, onTestFinished, test, vi } from 'vitest'
import {
  createSubscribable,
  displacedDocumentId,
  type DocumentConflict,
  type EditorDocumentAdapter,
  type LoadedDocument,
} from '../../core'
import {
  discardDocumentDraft,
  getDirtyDocumentSnapshots,
  getDocumentDraft,
  getOpenDocumentDraftIds,
  loadDocumentDraft,
  lockDocumentPaths,
  persistDocumentDraft,
  resolveDocumentConflict,
  seedDocumentDraft,
  subscribeDocumentDraft,
  syncDocumentDraftFromDisk,
  type ReconciledMoveState,
} from '../index'
import { trackOpenDocumentDrafts } from '../utils/draft-store'

const source = 'src.txt'
const target = 'dst.txt'
const empty = { text: '', revision: 'original', byteLength: 0 }

function workspace() {
  const adapter = {
    onDocumentReloaded: vi.fn(),
    getConflict: () => createSubscribable<DocumentConflict | undefined>(undefined),
    loadDocument: vi.fn<EditorDocumentAdapter['loadDocument']>(async () => undefined),
    saveDocument: vi.fn<EditorDocumentAdapter['saveDocument']>(async () => ({
      written: true,
      nextRevision: 'saved',
    })),
  }
  onTestFinished(() => {
    for (const id of getOpenDocumentDraftIds(adapter)) discardDocumentDraft(adapter, id)
  })
  return adapter
}

async function move(adapter: EditorDocumentAdapter, state?: ReconciledMoveState) {
  const lock = await lockDocumentPaths(adapter, [source, target])
  try {
    return lock.commitRename(source, target, state && new Map([[target, state]]))
  } finally {
    lock.release()
  }
}

async function displace(adapter: EditorDocumentAdapter, text: string) {
  seedDocumentDraft(adapter, source, empty)
  const occupant = seedDocumentDraft(adapter, target, empty)
  createEditorBufferSession(occupant.buffer).applyText(text)
  const { displaced } = await move(adapter)
  expect(displaced).toHaveLength(1)
  return displaced[0]!.to
}

async function closeSourcePane(adapter: EditorDocumentAdapter) {
  const track = trackOpenDocumentDrafts(adapter)
  track(new Set([source]))
  onTestFinished(() => track(new Set()))
  const closePane = subscribeDocumentDraft(adapter, source, () => {})
  seedDocumentDraft(adapter, source, empty)
  closePane()
  await Promise.resolve()
  expect(getDocumentDraft(adapter, source)).toBeUndefined()
}

test.each([
  ['an unopened', async () => {}],
  ['a background', closeSourcePane],
] as const)('moving %s file displaces a dirty target before autosave', async (_, prepare) => {
  const adapter = workspace()
  await prepare(adapter)
  const draft = seedDocumentDraft(adapter, target, empty)
  createEditorBufferSession(draft.buffer).applyText('mine')
  const changed = vi.fn()
  onTestFinished(subscribeDocumentDraft(adapter, target, changed))

  const { displaced } = await move(adapter)
  expect(displaced).toHaveLength(1)
  const id = displaced[0]!.to
  expect(changed).toHaveBeenCalledOnce()
  expect(getDocumentDraft(adapter, id)).toBe(draft)
  expect(getDocumentDraft(adapter, target)).toBeUndefined()
  expect(getDirtyDocumentSnapshots(adapter)).toMatchObject([
    { documentId: id, text: 'mine', missing: true, unconfirmed: true },
  ])
  syncDocumentDraftFromDisk(adapter, target, empty)
  expect(await persistDocumentDraft(adapter, target, { autosave: true })).toEqual({
    status: 'skipped',
  })
  expect(adapter.saveDocument).not.toHaveBeenCalled()

  adapter.loadDocument.mockResolvedValueOnce(empty)
  const replacement = await loadDocumentDraft(adapter, target)
  expect(replacement?.buffer.materializeFullText()).toBe('')
})

test('an autosave queued behind an unopened file move cannot write over the moved file', async () => {
  const adapter = workspace()
  const draft = seedDocumentDraft(adapter, target, empty)
  createEditorBufferSession(draft.buffer).applyText('mine')
  const lock = await lockDocumentPaths(adapter, [source, target])
  const save = persistDocumentDraft(adapter, target, { autosave: true })
  const { displaced } = lock.commitRename(source, target)
  lock.release()

  expect(await save).toEqual({ status: 'skipped' })
  expect(adapter.saveDocument).not.toHaveBeenCalled()
  expect(getDirtyDocumentSnapshots(adapter)).toMatchObject([
    { documentId: displaced[0]?.to, text: 'mine' },
  ])
})

test('a second move preserves the recovered draft and checkpoints both displaced texts', async () => {
  const previous = workspace()
  const firstId = await displace(previous, 'first')
  const [snapshot] = getDirtyDocumentSnapshots(previous)
  expect(snapshot?.documentId).toBe(firstId)

  const adapter = workspace()
  const recovered = seedDocumentDraft(adapter, firstId, {
    ...empty,
    revision: undefined,
    recoveredDraft: snapshot!,
  })
  const secondId = await displace(adapter, 'second')
  expect(secondId).not.toBe(firstId)
  expect(getDocumentDraft(adapter, firstId)).toBe(recovered)
  expect(getDirtyDocumentSnapshots(adapter)).toMatchObject([
    { documentId: firstId, text: 'first' },
    { documentId: secondId, text: 'second' },
  ])
})

test('a move reserves the ID of a recovery that is still loading', async () => {
  const adapter = workspace()
  const id = displacedDocumentId(1, target)
  const pending = Promise.withResolvers<LoadedDocument>()
  adapter.loadDocument.mockReturnValueOnce(pending.promise)
  const loading = loadDocumentDraft(adapter, id)
  const displaced = await displace(adapter, 'second')
  pending.resolve({
    ...empty,
    revision: undefined,
    recoveredDraft: { text: 'first', baseRevision: undefined },
  })
  const recovered = await loading
  expect(recovered?.buffer.materializeFullText()).toBe('first')
  expect(displaced).not.toBe(id)
})

test('a move preserves a detached open tab that already holds the candidate ID', async () => {
  const adapter = workspace()
  const id = displacedDocumentId(1, target)
  const track = trackOpenDocumentDrafts(adapter)
  track(new Set([id]))
  onTestFinished(() => track(new Set()))
  const detach = subscribeDocumentDraft(adapter, id, () => {})
  const original = seedDocumentDraft(adapter, id, empty)
  detach()
  await Promise.resolve()
  expect(getDocumentDraft(adapter, id)).toBeUndefined()
  expect(getOpenDocumentDraftIds(adapter)).toContain(id)

  const displaced = await displace(adapter, 'second')
  adapter.loadDocument.mockResolvedValueOnce(empty)
  expect(await loadDocumentDraft(adapter, id)).toBe(original)
  expect(displaced).not.toBe(id)
})

async function failedMove(alreadyMissing = false) {
  const adapter = workspace()
  const draft = seedDocumentDraft(adapter, source, empty)
  createEditorBufferSession(draft.buffer).applyText('mine')
  if (alreadyMissing) syncDocumentDraftFromDisk(adapter, source, undefined)
  await move(adapter, { kind: 'error', message: 'read failed' })
  expect(draft.error?.message).toBe('read failed')
  expect(await persistDocumentDraft(adapter, target)).toEqual({ status: 'skipped' })
  expect(adapter.saveDocument).not.toHaveBeenCalled()
  return { adapter, draft }
}

test('Keep mine compares the version found after a failed move read', async () => {
  const { adapter, draft } = await failedMove()
  const disk = { text: 'theirs', revision: 'latest', byteLength: 6 }
  expect(syncDocumentDraftFromDisk(adapter, target, disk)).toBe('conflict')
  expect(await persistDocumentDraft(adapter, target)).toEqual({ status: 'skipped' })
  expect(draft.conflict?.diskText).toBe('theirs')
  expect.soft(draft.error).toBeUndefined()
  const result = await resolveDocumentConflict(adapter, target, draft.conflict!, 'keep-mine')
  expect(result).toEqual({ status: 'saved' })
  expect(adapter.saveDocument).toHaveBeenCalledExactlyOnceWith(target, 'mine', 'latest')
})

test('confirmed absence after a failed move read permits only explicit creation', async () => {
  const { adapter, draft } = await failedMove()
  expect(syncDocumentDraftFromDisk(adapter, target, undefined)).toBe('missing')
  expect.soft(draft.error).toBeUndefined()
  expect(await persistDocumentDraft(adapter, target, { autosave: true })).toEqual({
    status: 'skipped',
  })
  expect(await persistDocumentDraft(adapter, target)).toEqual({ status: 'saved' })
  expect(adapter.saveDocument).toHaveBeenCalledExactlyOnceWith(target, 'mine', undefined)
})

test('confirming a previously missing draft clears the move error for subscribers', async () => {
  const { adapter, draft } = await failedMove(true)
  const changed = vi.fn()
  onTestFinished(subscribeDocumentDraft(adapter, target, changed))
  syncDocumentDraftFromDisk(adapter, target, undefined)
  expect(changed).toHaveBeenCalledOnce()
  expect(draft.error).toBeUndefined()
  expect(await persistDocumentDraft(adapter, target)).toEqual({ status: 'saved' })
  expect(adapter.saveDocument).toHaveBeenCalledExactlyOnceWith(target, 'mine', undefined)
})

function conflictedSource() {
  const adapter = workspace()
  const draft = seedDocumentDraft(adapter, source, empty)
  onTestFinished(subscribeDocumentDraft(adapter, source, () => {}))
  createEditorBufferSession(draft.buffer).applyText('mine')
  const disk = { text: 'theirs', revision: 'changed', byteLength: 6 }
  expect(syncDocumentDraftFromDisk(adapter, source, disk)).toBe('conflict')
  const take = () => resolveDocumentConflict(adapter, source, draft.conflict!, 'take-theirs')
  return { adapter, draft, disk, take }
}

test('a move cannot overtake the pending disk read for Take theirs', async () => {
  const { adapter, draft, disk, take } = conflictedSource()
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<LoadedDocument>()
  adapter.loadDocument.mockImplementationOnce(() => {
    started.resolve()
    return finish.promise
  })
  const reload = take()
  await started.promise
  const moving = move(adapter, { kind: 'error', message: 'read failed' })
  // A disjoint operation can finish while the move waits for the read.
  const other = await lockDocumentPaths(adapter, ['other.txt'])
  other.release()
  finish.resolve(disk)
  await Promise.all([moving, reload])
  expect(adapter.onDocumentReloaded).toHaveBeenCalledExactlyOnceWith(source)
  expect(draft.documentId).toBe(target)
  expect(draft.needsReconciliation).toBe(true)
  expect(draft.error?.message).toBe('read failed')
})

test('Take theirs queued behind a move skips the old conflict', async () => {
  const { adapter, draft, disk, take } = conflictedSource()
  adapter.loadDocument.mockResolvedValue(disk)
  const lock = await lockDocumentPaths(adapter, [source, target])
  const reload = take()
  await Promise.resolve()
  lock.commitRename(source, target)
  lock.release()
  expect(await reload).toEqual({ status: 'skipped' })
  expect(adapter.loadDocument).not.toHaveBeenCalled()
  expect(adapter.onDocumentReloaded).not.toHaveBeenCalled()
  expect(draft.buffer.materializeFullText()).toBe('mine')
  expect(draft.documentId).toBe(target)
})
