import { createEditorBufferSession } from '@singapore-editor/core'
import { expect, onTestFinished, test, vi } from 'vitest'
import { createSubscribable, type EditorDocumentAdapter, type LoadedDocument } from '../../core'
import {
  discardDocumentDraft,
  getDirtyDocumentSnapshots,
  getDocumentDraft,
  isDraftEntryDirty,
  loadDocumentDraft,
  persistDocumentDraft,
  resolveDocumentConflict,
  seedDocumentDraft,
  subscribeDocumentDraft,
  syncDocumentDraftFromDisk,
  trackOpenDocumentDrafts,
} from '../utils/draft-store'

const path = 'notes.txt'
const warning = 'Checkpoint failed'
const live = { text: 'mine', revision: 'mode-change', byteLength: 4 }
const missing: LoadedDocument = { text: '', revision: undefined, byteLength: 0, missing: true }
const recovered = { ...missing, recoveredDraft: { text: 'recovered', baseRevision: live.revision } }
const external = { text: 'theirs', revision: 'external', byteLength: 6 }

function open(doc: LoadedDocument) {
  const saveDocument = vi.fn<EditorDocumentAdapter['saveDocument']>(async () => ({
    written: true,
    nextRevision: 'durable',
  }))
  const adapter: EditorDocumentAdapter = {
    getConflict: () => createSubscribable(undefined),
    loadDocument: async () => external,
    saveDocument,
    onDurableSave: vi.fn(),
  }
  const stop = subscribeDocumentDraft(adapter, path, () => {})
  onTestFinished(() => {
    stop()
    discardDocumentDraft(adapter, path)
  })
  const draft = seedDocumentDraft(adapter, path, doc)
  return { adapter, draft, saveDocument, stop }
}

async function writeVolatile() {
  const state = open({ text: '', revision: 'start', byteLength: 0 })
  createEditorBufferSession(state.draft.buffer).applyText(live.text)
  state.saveDocument.mockResolvedValueOnce({
    written: true,
    nextRevision: 'volatile',
    durable: false,
    durabilityError: warning,
  })
  expect(await persistDocumentDraft(state.adapter, path)).toEqual({
    status: 'saved',
    durable: false,
  })
  return state
}

test('a mode change keeps the volatile save recoverable until a durable retry', async () => {
  const { adapter, draft, saveDocument } = await writeVolatile()
  expect(getDirtyDocumentSnapshots(adapter)).toHaveLength(1)
  const result = syncDocumentDraftFromDisk(adapter, path, { ...live, readOnly: true })
  expect(getDirtyDocumentSnapshots(adapter)).toMatchObject([
    { text: 'mine', baseRevision: live.revision, unconfirmed: true, durabilityError: warning },
  ])
  expect(result).toBe('unchanged')
  expect(isDraftEntryDirty(draft)).toBe(true)
  expect(draft.error?.message).toBe(warning)
  expect(await persistDocumentDraft(adapter, path)).toEqual({ status: 'skipped' })
  expect(adapter.onDurableSave).not.toHaveBeenCalled()
  syncDocumentDraftFromDisk(adapter, path, { ...live, revision: 'writable' })
  expect(await persistDocumentDraft(adapter, path)).toEqual({ status: 'saved' })
  expect(saveDocument).toHaveBeenLastCalledWith(path, live.text, 'writable')
  expect(adapter.onDurableSave).toHaveBeenCalledOnce()
  expect(draft.error).toBeUndefined()
  expect(getDirtyDocumentSnapshots(adapter)).toEqual([])
})

test('reopening a volatile checkpoint restores the warning and follows the live revision', async () => {
  const original = await writeVolatile()
  const [checkpoint] = getDirtyDocumentSnapshots(original.adapter)
  const { adapter, draft, saveDocument } = open({ ...live, recoveredDraft: checkpoint })
  expect(draft.error?.message).toBe(warning)
  expect(draft.revision).toBe(live.revision)
  syncDocumentDraftFromDisk(adapter, path, { ...live, revision: 'newer' })
  expect(getDirtyDocumentSnapshots(adapter)).toMatchObject([
    { baseRevision: 'newer', durabilityError: warning },
  ])
  await persistDocumentDraft(adapter, path)
  expect(saveDocument).toHaveBeenCalledExactlyOnceWith(path, live.text, 'newer')
  expect(getDirtyDocumentSnapshots(adapter)).toEqual([])
})

test('a matching live base advances the retry revision without losing later edits', async () => {
  const { adapter, draft, saveDocument } = await writeVolatile()
  const view = createEditorBufferSession(draft.buffer)
  view.setSelection(0)
  view.applyText('more ')
  expect(view.materializeFullText()).toBe('more mine')
  expect(syncDocumentDraftFromDisk(adapter, path, live)).toBe('unchanged')
  expect(getDirtyDocumentSnapshots(adapter)).toMatchObject([
    { text: 'more mine', baseText: 'mine', baseRevision: live.revision, durabilityError: warning },
  ])
  await persistDocumentDraft(adapter, path)
  expect(saveDocument).toHaveBeenLastCalledWith(path, 'more mine', live.revision)
})

test('a refused retry keeps the warning until the user takes the disk version', async () => {
  const { adapter, draft, saveDocument } = await writeVolatile()
  saveDocument.mockResolvedValueOnce({
    written: false,
    currentRevision: external.revision,
    currentText: external.text,
  })
  expect(await persistDocumentDraft(adapter, path)).toMatchObject({ status: 'conflict' })
  expect(draft.error?.message).toBe(warning)
  expect(await resolveDocumentConflict(adapter, path, draft.conflict!, 'take-theirs')).toEqual({
    status: 'reloaded',
  })
  expect(draft.error).toBeUndefined()
  expect(getDirtyDocumentSnapshots(adapter)).toEqual([])
})

test('ordinary recovered edits can still become clean on a matching read', () => {
  const { adapter, draft } = open({
    text: '',
    revision: 'start',
    byteLength: 0,
    recoveredDraft: { text: live.text, baseRevision: 'start' },
  })
  expect(draft.unconfirmed).toBe(true)
  expect(syncDocumentDraftFromDisk(adapter, path, live)).toBe('marked-clean')
  expect(getDirtyDocumentSnapshots(adapter)).toEqual([])
})

test.each([
  { operation: 'refresh', event: 'edit' },
  { operation: 'take-theirs', event: 'edit' },
  { operation: 'take-theirs', event: 'save-checkpoint' },
])(
  'keeps an edit made on $event during $operation recoverable and undoable',
  async ({ operation, event }) => {
    const { adapter, draft, saveDocument } = open(live)
    const view = createEditorBufferSession(draft.buffer)
    if (operation === 'take-theirs') view.applyText('discard me')
    const stop = draft.buffer.subscribe(({ change }) => {
      if (change.kind !== event) return
      stop()
      view.applyEdits([{ from: external.text.length, to: external.text.length, text: '!' }])
    })
    onTestFinished(stop)
    const result = syncDocumentDraftFromDisk(adapter, path, external)
    if (operation === 'take-theirs') {
      expect(result).toBe('conflict')
      expect(await resolveDocumentConflict(adapter, path, draft.conflict!, 'take-theirs')).toEqual({
        status: 'reloaded',
      })
    } else {
      expect(result).toBe('reloaded')
    }
    expect(view.materializeFullText()).toBe('theirs!')
    expect(getDirtyDocumentSnapshots(adapter)).toMatchObject([
      { text: 'theirs!', baseText: external.text, baseRevision: external.revision },
    ])
    expect(draft.byteLength).toBe(7)
    view.undo()
    expect(view.materializeFullText()).toBe(external.text)
    expect(view.canUndo()).toBe(false)
    expect(isDraftEntryDirty(draft)).toBe(false)
    view.redo()
    await persistDocumentDraft(adapter, path)
    expect(saveDocument).toHaveBeenCalledExactlyOnceWith(path, 'theirs!', external.revision)
  },
)

test('a new revision with the same text preserves undo and redo', async () => {
  const { adapter, draft, saveDocument } = open(live)
  const view = createEditorBufferSession(draft.buffer)
  view.setSelection(live.text.length)
  view.applyText('!')
  await persistDocumentDraft(adapter, path)
  expect(saveDocument).toHaveBeenCalledExactlyOnceWith(path, 'mine!', live.revision)

  const next = { text: 'mine!', revision: 'new-mode', byteLength: 5, languageId: 'markdown' }
  syncDocumentDraftFromDisk(adapter, path, next)
  expect(draft.languageId).toBe('markdown')
  expect(draft.revision).toBe(next.revision)
  view.undo()
  expect(view.materializeFullText()).toBe('mine')
  expect(isDraftEntryDirty(draft)).toBe(true)
  view.redo()
  expect(isDraftEntryDirty(draft)).toBe(false)

  view.setSelection(5)
  view.applyText('?')
  view.undo()
  syncDocumentDraftFromDisk(adapter, path, { ...next, revision: 'another-mode' })
  view.redo()
  expect(view.materializeFullText()).toBe('mine!?')
})

async function savedWithHistory() {
  const state = open({ text: '猫\n', revision: 'initial', byteLength: 4 })
  const view = createEditorBufferSession(state.draft.buffer)
  view.setSelection(2)
  view.applyText('😀')
  expect(await persistDocumentDraft(state.adapter, path)).toEqual({ status: 'saved' })
  view.applyText('?')
  view.undo()
  expect(isDraftEntryDirty(state.draft)).toBe(false)
  return { ...state, view }
}

test.each([
  { change: 'recreation', missing: true, text: '猫\n😀', byteLength: 8 },
  { change: 'a switch to CRLF', missing: false, text: '猫\r\n😀', byteLength: 9 },
])('keeps undo and redo across $change with the same editor text', async (change) => {
  const { adapter, draft, view } = await savedWithHistory()
  if (change.missing) {
    expect(syncDocumentDraftFromDisk(adapter, path, undefined)).toBe('missing')
    expect(draft.diskBaselineText).toBeUndefined()
  }
  const disk = { text: change.text, byteLength: change.byteLength, revision: 'new', readOnly: true }
  const materialize = vi.spyOn(draft.buffer, 'materializeFullText')
  expect(syncDocumentDraftFromDisk(adapter, path, disk)).toBe('unchanged')
  expect(materialize).not.toHaveBeenCalled()
  expect(draft.missing).toBe(false)
  expect(draft.byteLength).toBe(8)
  expect(await persistDocumentDraft(adapter, path)).toEqual({ status: 'skipped' })

  syncDocumentDraftFromDisk(adapter, path, { ...disk, readOnly: false })
  view.undo()
  expect(getDirtyDocumentSnapshots(adapter)).toMatchObject([
    { text: '猫\n', baseText: disk.text, baseRevision: disk.revision },
  ])
  view.redo()
  expect(isDraftEntryDirty(draft)).toBe(false)
  view.redo()
  expect(view.materializeFullText()).toBe('猫\n😀?')
})

test('a different character with the same encoded length still replaces the saved text', async () => {
  const { adapter, draft, view } = await savedWithHistory()
  const disk = { text: '猫\r\n😁', byteLength: 9, revision: 'changed' }
  expect(syncDocumentDraftFromDisk(adapter, path, disk)).toBe('reloaded')
  expect(view.materializeFullText()).toBe('猫\n😁')
  expect(draft.diskBaselineText).toBe(disk.text)
  expect(view.canUndo()).toBe(false)
  expect(view.canRedo()).toBe(false)
})

test('an empty file appearing for the first time still creates an editable buffer', () => {
  const { adapter, draft } = open({ text: '', byteLength: 0, revision: undefined, missing: true })
  const disk = { text: '', byteLength: 0, revision: 'created' }
  expect(syncDocumentDraftFromDisk(adapter, path, disk)).toBe('reloaded')
  expect(draft.hasBuffer).toBe(true)
  expect(draft.missing).toBe(false)
})

test('undo stops at the text that a disk refresh confirmed', () => {
  const { adapter, draft } = open({ text: '', byteLength: 0, revision: 'initial' })
  const view = createEditorBufferSession(draft.buffer)
  view.applyText('1')
  const disk = { text: '1', byteLength: 1, revision: 'confirmed' }
  expect(syncDocumentDraftFromDisk(adapter, path, disk)).toBe('marked-clean')
  view.applyText('2')
  view.undo()
  expect(view.materializeFullText()).toBe('1')
  expect(isDraftEntryDirty(draft)).toBe(false)
  view.undo()
  expect(view.materializeFullText()).toBe('')
})

test.each([true, false])(
  'Keep mine follows the latest read-only flag (%s) after Take theirs finds another revision',
  async (readOnly) => {
    const { adapter, draft, saveDocument } = open(live)
    createEditorBufferSession(draft.buffer).applyText('!')
    const first = { ...external, readOnly: !readOnly, languageId: 'plaintext' }
    expect(syncDocumentDraftFromDisk(adapter, path, first)).toBe('conflict')
    const latest = { ...external, revision: 'newer', readOnly, languageId: 'markdown' }
    adapter.loadDocument = async () => latest
    const result = await resolveDocumentConflict(adapter, path, draft.conflict!, 'take-theirs')
    expect(result.status).toBe('conflict')
    expect(draft.conflict?.diskRevision).toBe('newer')
    expect(draft.languageId).toBe('markdown')
    expect(draft.readOnly).toBe(readOnly)
    const retry = await resolveDocumentConflict(adapter, path, draft.conflict!, 'keep-mine')
    expect(retry.status).toBe(readOnly ? 'skipped' : 'saved')
    expect(saveDocument).toHaveBeenCalledTimes(readOnly ? 0 : 1)
  },
)

test('an absent file can be recreated when its adapter lifts the read-only restriction', async () => {
  const { adapter, draft, saveDocument } = open({ ...live, readOnly: true })
  syncDocumentDraftFromDisk(adapter, path, { ...missing, readOnly: true })
  expect(await persistDocumentDraft(adapter, path)).toEqual({ status: 'skipped' })
  syncDocumentDraftFromDisk(adapter, path, { ...missing, readOnly: false })
  expect(draft.readOnly).toBe(false)
  expect(await persistDocumentDraft(adapter, path, { autosave: true })).toEqual({
    status: 'skipped',
  })
  expect(await persistDocumentDraft(adapter, path)).toEqual({ status: 'saved' })
  expect(saveDocument).toHaveBeenCalledExactlyOnceWith(path, live.text, undefined)
})

test('a missing conflict result without metadata preserves the existing write restriction', async () => {
  const { adapter, draft, saveDocument } = open(live)
  createEditorBufferSession(draft.buffer).applyText('!')
  const first = { ...external, readOnly: true, languageId: 'markdown' }
  expect(syncDocumentDraftFromDisk(adapter, path, first)).toBe('conflict')
  adapter.loadDocument = async () => ({
    text: '',
    revision: undefined,
    byteLength: 0,
    missing: true,
  })
  const result = await resolveDocumentConflict(adapter, path, draft.conflict!, 'take-theirs')
  expect(result.status).toBe('conflict')
  expect(draft.conflict?.diskRevision).toBeUndefined()
  const retry = await resolveDocumentConflict(adapter, path, draft.conflict!, 'keep-mine')
  expect(retry.status).toBe('skipped')
  expect(saveDocument).not.toHaveBeenCalled()
  expect(draft.languageId).toBe('markdown')
  expect(draft.readOnly).toBe(true)
})

test.each([
  { initial: true, disk: { ...missing, readOnly: false }, readOnly: false },
  { initial: false, disk: { ...missing, readOnly: true }, readOnly: true },
  { initial: true, disk: missing, readOnly: true },
  { initial: false, disk: missing, readOnly: false },
  { initial: true, disk: recovered, readOnly: true },
  { initial: false, disk: recovered, readOnly: false },
  { initial: true, disk: { ...recovered, readOnly: false }, readOnly: false },
  { initial: false, disk: { ...recovered, readOnly: true }, readOnly: true },
])(
  'reopening a missing file before refresh uses readOnly=$readOnly (was $initial, case %#)',
  async ({ initial, disk, readOnly }) => {
    const { adapter, draft, saveDocument, stop } = open({ ...live, readOnly: initial })
    const track = trackOpenDocumentDrafts(adapter)
    track(new Set([path]))
    onTestFinished(() => track(new Set()))
    stop()
    await Promise.resolve()
    expect(getDocumentDraft(adapter, path)).toBeUndefined()

    adapter.loadDocument = async () => disk
    onTestFinished(subscribeDocumentDraft(adapter, path, () => {}))
    const reopened = (await loadDocumentDraft(adapter, path))!
    const text = disk.recoveredDraft?.text ?? live.text
    if (!disk.recoveredDraft) expect(reopened).toBe(draft)
    expect(reopened.missing).toBe(true)
    expect(reopened.buffer.materializeFullText()).toBe(text)
    expect(reopened.unconfirmed).toBe(Boolean(disk.recoveredDraft))
    expect(await persistDocumentDraft(adapter, path, { autosave: true })).toEqual({
      status: 'skipped',
    })
    const result = await persistDocumentDraft(adapter, path)
    expect(result.status).toBe(readOnly ? 'skipped' : 'saved')
    expect(saveDocument.mock.calls).toEqual(readOnly ? [] : [[path, text, undefined]])
    expect(reopened.readOnly).toBe(readOnly)
  },
)
