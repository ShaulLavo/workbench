import { expect, test, vi } from 'vitest'
import { createEditorBufferSession } from '@singapore-editor/core'
import { createDocumentLogicalRevisionScope } from '@singapore-editor/core/internals'
import { Editor } from '@singapore-editor/dom'
import { arrayLspLineStarts, LspWorkspace } from '@singapore-editor/lsp'
import type { ApplyWorkspaceEditRequest } from '@singapore-editor/lsp/editor'
import type { WorkbenchLspBindings } from '../lsp/bridge'
import { LanguageProject } from '../lsp/project'
import { ProjectTreeState } from '../../core'
import {
  getDocumentDraft,
  getOpenDocumentDraftIds,
  loadDocumentDraft,
  resolveDocumentConflict,
  seedDocumentDraft,
} from '../utils/draft-store'
import { projectDocuments } from './lsp-fixture'

const main = 'main.lang'
const other = 'calls.lang'
const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }
const primary = 'primary'
const next = 'next'
const findReferences = 'editor.action.goToReferences'

function client() {
  return {
    workspace: new LspWorkspace(),
    async request<T>() {
      return { kind: 'full', items: [] } as T
    },
  }
}

async function setup(mirror = false, caller = 'old()', callerRange = range) {
  const f = projectDocuments([
    [main, 'old'],
    [other, caller],
  ])
  const { docs } = f
  const error = vi.fn()
  docs.error = error
  docs.retain(main)
  const session = createEditorBufferSession((await loadDocumentDraft(docs.adapter, main))!.buffer)
  let active = primary
  const host = {
    docs,
    activeView: () => active,
    currentPath: () => main,
    visiblePaths: () => [main],
    sessionFor: (path: string) => (path === main ? session : undefined),
    showDrafts: vi.fn(),
    openLocation: vi.fn(),
    showReferences: vi.fn(),
  }
  const project = new LanguageProject({
    host,
    root: '/src',
    store: mirror ? f.worker : undefined,
    policy: { isSource: (path) => path.endsWith('.lang') },
  })
  await project.files.start()
  const connection = client()
  project.setClient(connection)
  let bindings!: WorkbenchLspBindings
  project.plugin(primary, (options) => {
    bindings = options
    return { name: 'fixture', activate: () => [] }
  })
  const uri = project.files.uri(main)
  const point = session.buffer.getDocumentSyncPoint()
  const request: ApplyWorkspaceEditRequest = {
    guard: {
      documents: [
        {
          uri,
          version: 1,
          textSnapshot: session.getTextSnapshot(),
          sourceRevision: point.revision,
          sourceSegment: point.segment,
        },
      ],
      isCurrent: () => session.buffer.getDocumentSyncPoint() === point,
    },
    logicalRevisionScope: createDocumentLogicalRevisionScope(),
    originUri: uri,
    originVersion: 1,
    plan: {
      annotations: new Map(),
      operations: [main, other].map((path) => ({
        kind: 'text-document',
        uri: project.files.uri(path),
        version: null,
        edits: [{ range: path === main ? range : callerRange, newText: 'renamed' }],
      })),
    },
    source: 'rename',
    serverId: 'test',
    label: 'Rename',
    signal: new AbortController().signal,
  }
  return {
    ...f,
    host,
    project,
    session,
    connection,
    error,
    request,
    bindings,
    switchView() {
      active = next
    },
    [Symbol.dispose]() {
      project.dispose()
      f[Symbol.dispose]()
    },
  }
}

test('one borrowed client checks and renames both live and closed sources without saving', async () => {
  using f = await setup()
  const request = vi.spyOn(f.connection, 'request')
  expect(await f.project.check(new AbortController().signal)).toEqual({
    files: 2,
    skipped: 0,
    items: [],
  })
  expect(request.mock.calls.map((call: unknown[]) => call[1])).toEqual([
    { textDocument: { uri: 'file:///src/main.lang' } },
    { textDocument: { uri: 'file:///src/calls.lang' } },
  ])
  expect(f.project.beginRename()).toBe(true)
  expect(await f.bindings.onApplyWorkspaceEdit!(f.request)).toEqual({ status: 'applied' })
  expect(f.host.showDrafts).toHaveBeenCalledWith([main, other])
  expect(f.docs.dirty.getSnapshot()).toEqual(new Set([main, other]))
  expect(f.docs.exportText(other)).toBe('renamed()')
  expect(f.session.materializeFullText()).toBe('renamed')
  expect(f.disk.get(other)).toBe('old()')
  f.session.undo()
  expect(f.session.materializeFullText()).toBe('old')
})

test.each([false, true])(
  'rename accepts an unchanged closed CRLF caller with mirror=%s',
  async (mirror) => {
    const caller = 'old()\r\n'
    using f = await setup(mirror, caller)
    expect(f.docs.exportText(other)).toBeUndefined()
    expect(f.project.beginRename()).toBe(true)
    expect(await f.bindings.onApplyWorkspaceEdit!(f.request)).toEqual({ status: 'applied' })
    expect(f.session.materializeFullText()).toBe('renamed')
    expect(f.docs.exportText(other)).toBe('renamed()\n')
    expect(f.disk.get(other)).toBe(caller)
  },
)

test('rename uses the line breaks sent to the mirror for an unopened caller', async () => {
  const caller = '// a\r// b\r\n// c\nold()'
  const call = { start: { line: 3, character: 0 }, end: { line: 3, character: 3 } }
  using f = await setup(true, caller, call)
  expect(f.docs.exportText(other)).toBeUndefined()
  const mirrored = f.worker.values.get('/src/' + other)
  expect(f.project.beginRename()).toBe(true)
  expect(await f.bindings.onApplyWorkspaceEdit!(f.request)).toEqual({ status: 'applied' })
  expect(f.session.materializeFullText()).toBe('renamed')
  expect(mirrored).toBe('// a\n// b\n// c\nold()')
  expect(f.docs.exportText(other)).toBe('// a\n// b\n// c\nrenamed()')
  expect(f.disk.get(other)).toBe(caller)
})

test.each([
  { kind: 'string', literal: '"a\u2028b"' },
  { kind: 'template', literal: '`a\u2029b`' },
])(
  'rename leaves a mirrored caller with a Unicode separator in a $kind untouched',
  async ({ literal }) => {
    const caller = 'old(); const text = ' + literal
    using f = await setup(true, caller)
    expect.soft(f.worker.values.get('/src/' + other)).toBe(caller)
    expect(f.project.beginRename()).toBe(true)
    expect(await f.bindings.onApplyWorkspaceEdit!(f.request)).toMatchObject({ status: 'failed' })
    expect(f.session.materializeFullText()).toBe('old')
    expect(f.docs.snapshots()).toEqual([])
    expect(f.disk.get(other)).toBe(caller)
  },
)

test('rename rejects a disk range that would edit a comment in the normalized buffer', async () => {
  const caller = '/*\u2028abc */\nold()'
  const call = { start: { line: 1, character: 0 }, end: { line: 1, character: 3 } }
  using f = await setup(false, caller, call)
  expect(f.project.beginRename()).toBe(true)
  expect(await f.bindings.onApplyWorkspaceEdit!(f.request)).toMatchObject({ status: 'failed' })
  expect(f.session.materializeFullText()).toBe('old')
  expect(f.docs.snapshots()).toEqual([])
  expect(f.disk.get(other)).toBe(caller)
})

test('rename still rejects a CRLF caller edited on disk after indexing', async () => {
  using f = await setup(false, 'old()\r\n')
  f.disk.set(other, 'run()\r\n')
  expect(f.project.beginRename()).toBe(true)
  expect(await f.bindings.onApplyWorkspaceEdit!(f.request)).toMatchObject({ status: 'failed' })
  expect(f.session.materializeFullText()).toBe('old')
  expect(f.disk.get(other)).toBe('run()\r\n')
  expect(f.docs.snapshots()).toEqual([])
})

type Fixture = Awaited<ReturnType<typeof setup>>

async function expectBlankRecreation(f: Fixture) {
  expect(f.session.materializeFullText()).toBe('old')
  expect(f.docs.snapshots()).toEqual([])
  expect(f.host.showDrafts).not.toHaveBeenCalled()
  f.disk.delete(other)
  await f.docs.sync()
  await f.project.files.load()
  expect(f.docs.paths.getSnapshot()).toEqual([main])
  expect.soft(getOpenDocumentDraftIds(f.docs.adapter)).toEqual([main])
  f.docs.retain(other)
  const blank = seedDocumentDraft(f.docs.adapter, other, {
    text: '',
    byteLength: 0,
    revision: 'new',
  })
  expect(blank.buffer.materializeFullText()).toBe('')
}

test('cancelling rename before the first read leaves the caller unopened', async () => {
  using f = await setup()
  const read = vi.spyOn(f.workspace, 'read')
  expect(f.project.beginRename()).toBe(true)
  const request = { ...f.request, signal: AbortSignal.abort() }
  expect(await f.bindings.onApplyWorkspaceEdit!(request)).toEqual({ status: 'cancelled' })
  expect(read).not.toHaveBeenCalled()
  await expectBlankRecreation(f)
})

function pauseRead(f: Fixture, target: string) {
  const { read } = f.workspace
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  f.workspace.read = async (path) => {
    if (path !== target) return read(path)
    started.resolve()
    await resume.promise
    return read(path)
  }
  return { started: started.promise, resume: resume.resolve }
}

test('a second rename keeps the caller loaded when the first rename releases it', async () => {
  using f = await setup()
  const origin = pauseRead(f, main)
  expect(f.project.beginRename()).toBe(true)
  const first = f.bindings.onApplyWorkspaceEdit!(f.request)
  await origin.started
  const caller = await loadDocumentDraft(f.docs.adapter, other)

  const validation = pauseRead(f, other)
  expect(f.project.beginRename()).toBe(true)
  const second = f.bindings.onApplyWorkspaceEdit!(f.request)
  await validation.started
  origin.resume()
  expect(await first).toEqual({ status: 'cancelled' })
  validation.resume()
  expect(await second).toEqual({ status: 'applied' })
  expect(getDocumentDraft(f.docs.adapter, other)).toBe(caller)
  expect(f.docs.exportText(other)).toBe('renamed()')
  expect(f.docs.dirty.getSnapshot()).toEqual(new Set([main, other]))
  expect(f.host.showDrafts).toHaveBeenCalledExactlyOnceWith([main, other])
})

test.each([false, true])(
  'switching panes during rename keeps only an opened caller (open=%s)',
  async (open) => {
    using f = await setup()
    const read = pauseRead(f, other)
    expect(f.project.beginRename()).toBe(true)
    const result = f.bindings.onApplyWorkspaceEdit!(f.request)
    await read.started
    if (open) f.docs.retain(other)
    const opening = open ? loadDocumentDraft(f.docs.adapter, other) : undefined
    f.switchView()
    read.resume()
    expect(await result).toEqual({ status: 'cancelled' })
    if (!opening) return await expectBlankRecreation(f)
    const draft = (await opening)!
    expect(getDocumentDraft(f.docs.adapter, other)).toBe(draft)
    f.disk.delete(other)
    await f.docs.sync()
    expect(draft.missing).toBe(true)
    expect(f.docs.exportText(other)).toBe('old()')
  },
)

test('a read-only caller is released when rename fails', async () => {
  using f = await setup()
  const { read } = f.workspace
  f.workspace.read = async (path) => {
    const file = await read(path)
    return path === other && file ? { ...file, readOnly: true } : file
  }
  expect(f.project.beginRename()).toBe(true)
  expect(await f.bindings.onApplyWorkspaceEdit!(f.request)).toMatchObject({ status: 'failed' })
  await expectBlankRecreation(f)
})

test('a refused edit group releases a caller that passed validation', async () => {
  using f = await setup()
  const author = f.session.buffer.setEditAuthor((snapshot) => snapshot)
  try {
    expect(f.project.beginRename()).toBe(true)
    expect(await f.bindings.onApplyWorkspaceEdit!(f.request)).toMatchObject({ status: 'failed' })
  } finally {
    author.dispose()
  }
  await expectBlankRecreation(f)
})

function recoverCaller(f: Fixture) {
  const { loadDocument } = f.docs.adapter
  f.docs.adapter.loadDocument = async (path) => {
    const file = await loadDocument(path)
    if (!file || path !== other) return file
    return { ...file, recoveredDraft: { text: 'my + old()', baseRevision: file.revision } }
  }
}

test('a recovered caller discovered by rename is preserved in the dirty set', async () => {
  using f = await setup()
  recoverCaller(f)
  expect(f.project.beginRename()).toBe(true)
  expect(await f.bindings.onApplyWorkspaceEdit!(f.request)).toEqual({ status: 'cancelled' })
  expect(f.docs.exportText(other)).toBe('my + old()')
  expect(f.docs.snapshots()).toMatchObject([{ documentId: other, text: 'my + old()' }])
  expect(f.docs.dirty.getSnapshot()).toEqual(new Set([other]))
})

test.each([false, true])(
  'a caller finishes loading between rename refusal and pruning (recovered=%s)',
  async (recovered) => {
    using f = await setup()
    const retain = vi.spyOn(f.docs, 'retain')
    if (recovered) recoverCaller(f)
    const read = pauseRead(f, other)
    f.disk.delete(main)
    expect(f.project.beginRename()).toBe(true)
    // Hold the store's queued prune while the pending adapter read finishes.
    vi.useFakeTimers({ toFake: ['queueMicrotask'] })
    try {
      const result = f.bindings.onApplyWorkspaceEdit!(f.request)
      await read.started
      const loading = loadDocumentDraft(f.docs.adapter, other)
      expect(await result).toMatchObject({ status: 'failed', message: /main.lang changed/ })
      read.resume()
      expect(await loading).toBeDefined()
      vi.runAllTicks()
    } finally {
      vi.useRealTimers()
    }
    expect(f.session.materializeFullText()).toBe('old')
    expect(f.host.showDrafts).not.toHaveBeenCalled()
    expect(getOpenDocumentDraftIds(f.docs.adapter)).toEqual(recovered ? [main, other] : [main])
    expect(f.docs.dirty.getSnapshot()).toEqual(new Set(recovered ? [other] : []))
    if (recovered) expect(f.docs.exportText(other)).toBe('my + old()')
    f.session.applyText('!')
    expect(retain).not.toHaveBeenCalledWith(main)
  },
)

test('a concurrent edit while rename checks disk stays dirty without an open pane', async () => {
  using f = await setup()
  const read = pauseRead(f, main)
  expect(f.project.beginRename()).toBe(true)
  const result = f.bindings.onApplyWorkspaceEdit!(f.request)
  await read.started
  const draft = (await loadDocumentDraft(f.docs.adapter, other))!
  const view = createEditorBufferSession(draft.buffer)
  view.setSelection(0)
  view.applyText('my + ')
  read.resume()
  expect(await result).toEqual({ status: 'cancelled' })
  expect(f.docs.exportText(other)).toBe('my + old()')
  expect(f.docs.dirty.getSnapshot()).toEqual(new Set([other]))
  view.undo()
  expect(f.docs.exportText(other)).toBe('old()')
  expect(f.docs.dirty.getSnapshot().size).toBe(0)
})

test('a current code action reports why it cannot run without changing any draft', async () => {
  using f = await setup()
  const apply = (signal = f.request.signal) =>
    f.bindings.onApplyWorkspaceEdit!({ ...f.request, signal, source: 'code-action', label: 'Fix' })
  expect(await apply()).toMatchObject({ status: 'failed', message: /code actions/i })
  expect(f.docs.exportText(main)).toBe('old')
  expect(f.docs.exportText(other)).toBeUndefined()
  expect(f.docs.snapshots()).toEqual([])
  expect(f.host.showDrafts).not.toHaveBeenCalled()
  expect(await apply(AbortSignal.abort())).toEqual({ status: 'cancelled' })
  f.switchView()
  expect(await apply()).toEqual({ status: 'cancelled' })
})

test('the initiating view, generation and connection must stay current through rename', async () => {
  using f = await setup()
  const apply = () => f.bindings.onApplyWorkspaceEdit!(f.request)
  expect(f.project.beginRename()).toBe(true)
  f.project.setClient(client())
  expect(await apply()).toEqual({ status: 'cancelled' })
  expect(f.project.beginRename()).toBe(true)
  f.project.files.attachmentChanged(other)
  expect(await apply()).toEqual({ status: 'cancelled' })
  expect(f.project.beginRename()).toBe(true)
  f.switchView()
  expect(await apply()).toEqual({ status: 'cancelled' })
  f.docs.treeState.set(ProjectTreeState.Incomplete)
  expect(f.project.beginRename()).toBe(false)
  expect(f.docs.snapshots()).toEqual([])
  expect(f.host.showDrafts).not.toHaveBeenCalled()
})

test('only the active view can open definitions or reference previews', async () => {
  using f = await setup()
  const target = { path: other, uri: f.project.files.uri(other), range }
  const options = { kind: 'definition', openMode: 'aside' } as const
  const open = () => {
    f.bindings.onOpenDefinition!(target, options)
    f.bindings.onOpenReferences!({ uri: f.request.originUri, targets: [target] })
  }
  open()
  f.switchView()
  open()
  expect(f.host.openLocation).toHaveBeenCalledExactlyOnceWith(
    { path: other, line: 1, column: 1 },
    options,
  )
  expect(f.host.showReferences).toHaveBeenCalledExactlyOnceWith([
    { path: other, line: 1, column: 1, before: '', match: 'old', after: '()' },
  ])
})

test('reconnecting the same client cannot publish a late project check', async () => {
  using f = await setup()
  const result = f.project.check(new AbortController().signal)
  f.project.setClient(undefined)
  f.project.setClient(f.connection)
  await expect(result).rejects.toMatchObject({ name: 'AbortError' })
})

async function closeDirtyCaller(f: Awaited<ReturnType<typeof setup>>) {
  f.docs.retain(other)
  const draft = (await loadDocumentDraft(f.docs.adapter, other))!
  const view = createEditorBufferSession(draft.buffer)
  view.setSelection(0)
  view.applyText('x + ')
  f.project.files.attachmentChanged(other)
  expect(f.docs.exportText(other)).toBe('x + old()')
}

test('unversioned disk ranges cannot overwrite an unsaved prefix after the caller closes', async () => {
  using f = await setup()
  await closeDirtyCaller(f)
  await f.project.files.load()
  expect(f.project.files.indexed(other)).toBe('old()')
  expect(f.project.beginRename()).toBe(true)
  expect(await f.bindings.onApplyWorkspaceEdit!(f.request)).toMatchObject({ status: 'failed' })
  expect(f.host.showDrafts).not.toHaveBeenCalled()
  expect(f.session.materializeFullText()).toBe('old')
  expect(f.docs.exportText(other)).toBe('x + old()')
  expect(f.disk.get(other)).toBe('old()')
})

test('a mirrored caller uses the shifted range of the unsaved text sent on handoff', async () => {
  using f = await setup(true)
  await closeDirtyCaller(f)
  expect(f.worker.values.get('/src/' + other)).toBe('x + old()')
  const shifted = { start: { line: 0, character: 4 }, end: { line: 0, character: 7 } }
  const operations = f.request.plan.operations.map((op) => {
    if (op.kind !== 'text-document' || op.uri === f.request.originUri) return op
    return { ...op, edits: [{ range: shifted, newText: 'renamed' }] }
  })
  expect(f.project.beginRename()).toBe(true)
  const result = await f.bindings.onApplyWorkspaceEdit!({
    ...f.request,
    plan: { ...f.request.plan, operations },
  })
  expect(result).toEqual({ status: 'applied' })
  expect(f.docs.exportText(other)).toBe('x + renamed()')
  expect(f.disk.get(other)).toBe('old()')
})

test('taking the disk version before detach restores a caller to the next rename', async () => {
  using f = await setup(true)
  f.docs.retain(other)
  const draft = (await loadDocumentDraft(f.docs.adapter, other))!
  const view = createEditorBufferSession(draft.buffer)
  view.setSelection(0, 5)
  view.applyText('different()')
  f.disk.set(other, 'old(1)')
  await f.docs.sync()
  await f.project.files.load()
  expect(f.worker.values.get('/src/' + other)).toBe('different()')
  const result = await resolveDocumentConflict(
    f.docs.adapter,
    other,
    draft.conflict!,
    'take-theirs',
  )
  expect(result.status).toBe('reloaded')
  f.project.files.attachmentChanged(other)
  expect(f.project.beginRename()).toBe(false)
  await f.project.files.load()
  expect(f.worker.values.get('/src/' + other)).toBe('old(1)')
  expect(f.project.beginRename()).toBe(true)
  expect(await f.bindings.onApplyWorkspaceEdit!(f.request)).toEqual({ status: 'applied' })
  expect(f.docs.exportText(other)).toBe('renamed(1)')
  expect(f.disk.get(other)).toBe('old(1)')
})

function openReferences(f: Awaited<ReturnType<typeof setup>>, character = 0) {
  const uri = f.project.files.uri(main)
  const call = { start: { line: 0, character }, end: { line: 0, character: character + 3 } }
  return f.bindings.onOpenReferences!({
    uri,
    targets: [
      { path: main, uri, range },
      { path: other, uri: f.project.files.uri(other), range: call },
    ],
  })
}

const declaration = { path: main, line: 1, column: 1, before: '', match: 'old', after: '' }

test.each([false, true])(
  'references keep the declaration and only show a matching closed draft with mirror=%s',
  async (mirror) => {
    using f = await setup(mirror)
    await closeDirtyCaller(f)
    expect(openReferences(f, mirror ? 4 : 0)).toBe(true)
    const caller = { ...declaration, path: other, column: 5, before: 'x + ', after: '()' }
    expect(f.host.showReferences).toHaveBeenCalledExactlyOnceWith(
      mirror ? [declaration, caller] : [declaration],
    )
  },
)

test.each([false, true])(
  'references survive loading an unedited caller with a byte order mark (mirror=%s)',
  async (mirror) => {
    using f = await setup(mirror, '\uFEFF// c\nold()')
    const uri = f.project.files.uri(other)
    const call = { start: { line: 1, character: 0 }, end: { line: 1, character: 3 } }
    const reply = { uri: f.project.files.uri(main), targets: [{ path: other, uri, range: call }] }
    const hit = { ...declaration, path: other, line: 2, after: '()' }
    expect(f.bindings.onOpenReferences!(reply)).toBe(true)
    expect(f.host.showReferences).toHaveBeenLastCalledWith([hit])
    f.docs.retain(other)
    const draft = (await loadDocumentDraft(f.docs.adapter, other))!
    expect(f.bindings.onOpenReferences!(reply)).toBe(true)
    expect(f.host.showReferences).toHaveBeenLastCalledWith([hit])

    const view = createEditorBufferSession(draft.buffer)
    view.setSelection(5, 8)
    view.applyText('run')
    expect(f.bindings.onOpenReferences!(reply)).toBe(true)
    expect(f.host.showReferences).toHaveBeenLastCalledWith([])
  },
)

test.each([
  { mirror: false, marks: 1 },
  { mirror: true, marks: 1 },
  { mirror: false, marks: 2 },
  { mirror: true, marks: 2 },
])('first-line references skip exactly one byte order mark %o', async ({ mirror, marks }) => {
  const caller = '\uFEFF'.repeat(marks) + 'import { old } from "./main"\nold()\n'
  using f = await setup(mirror, caller)
  const text = caller.slice(1)
  if (mirror) expect(f.worker.values.get('/src/' + other)).toBe(text)
  const character = text.indexOf('old')
  const hits = [
    declaration,
    {
      ...declaration,
      path: other,
      column: character + 1,
      before: 'import { ',
      after: ' } from "./main"',
    },
  ]
  expect(f.docs.exportText(other)).toBeUndefined()
  expect(openReferences(f, character)).toBe(true)
  expect(f.host.showReferences).toHaveBeenCalledExactlyOnceWith(hits)

  f.docs.retain(other)
  await loadDocumentDraft(f.docs.adapter, other)
  expect(openReferences(f, character)).toBe(true)
  expect(f.host.showReferences).toHaveBeenLastCalledWith(hits)
})

test('a reference preview does not relax the disk check for an unversioned rename', async () => {
  const caller = '\uFEFFold()'
  using f = await setup(false, caller)
  expect(openReferences(f)).toBe(true)
  expect(f.project.files.indexed(other)).toBe(caller)
  expect(f.project.beginRename()).toBe(true)
  expect(await f.bindings.onApplyWorkspaceEdit!(f.request)).toMatchObject({ status: 'failed' })
  expect(f.session.materializeFullText()).toBe('old')
  expect(f.docs.snapshots()).toEqual([])
  expect(f.disk.get(other)).toBe(caller)
})

test('references drop a closed disk range even when the replacement has the same length', async () => {
  using f = await setup()
  f.docs.retain(other)
  const draft = (await loadDocumentDraft(f.docs.adapter, other))!
  const view = createEditorBufferSession(draft.buffer)
  view.setSelection(0, 3)
  view.applyText('run')
  f.project.files.attachmentChanged(other)
  expect(openReferences(f)).toBe(true)
  expect(f.host.showReferences).toHaveBeenCalledExactlyOnceWith([declaration])
})

/** A plugin whose Find References request stays open until the test releases the reply. */
function referenceSearch(f: Awaited<ReturnType<typeof setup>>) {
  let bindings!: WorkbenchLspBindings
  const plugin = f.project.plugin(primary, (options) => {
    bindings = options
    return {
      name: 'fixture',
      activate: (context) =>
        context.registerCommandContribution({
          createContribution: (commands) => commands.registerCommand(findReferences, () => true),
        }),
    }
  })
  const editor = new Editor(document.createElement('div'), { plugins: [plugin] })
  return {
    start: () => expect(editor.dispatchCommand(findReferences)).toBe(true),
    release: (character?: number) => openReferences({ ...f, bindings }, character),
    [Symbol.dispose]: () => editor.dispose(),
  }
}

async function refresh(f: Awaited<ReturnType<typeof setup>>, text: string) {
  f.disk.set(other, text)
  await f.docs.sync()
  await f.project.files.load()
}

test.each([false, true])(
  'a late reference reply skips files whose text changed in a refresh (mirror=%s)',
  async (mirror) => {
    using f = await setup(mirror)
    using search = referenceSearch(f)
    const caller = { ...declaration, path: other, after: '()' }
    search.start()
    await refresh(f, 'old()')
    expect(search.release()).toBe(true)
    expect(f.host.showReferences).toHaveBeenLastCalledWith([declaration, caller])

    search.start()
    await refresh(f, 'run(old())')
    expect(search.release()).toBe(true)
    expect(f.host.showReferences).toHaveBeenLastCalledWith([declaration])

    search.start()
    expect(search.release()).toBe(true)
    expect(f.host.showReferences).toHaveBeenLastCalledWith([
      declaration,
      { ...caller, match: 'run', after: '(old())' },
    ])
  },
)

async function openCaller(f: Awaited<ReturnType<typeof setup>>) {
  f.docs.retain(other)
  const { buffer } = (await loadDocumentDraft(f.docs.adapter, other))!
  const uri = f.project.files.uri(other)
  const source = () => {
    const { revision, segment } = buffer.getDocumentSyncPoint()
    return {
      sourceRevision: revision,
      sourceSegment: segment,
      textSnapshot: buffer.getTextSnapshot(),
      lineStarts: arrayLspLineStarts([0]),
    }
  }
  const { workspace } = f.connection
  workspace.openDocumentSnapshot({ uri, languageId: 'lang', ...source() })
  const session = createEditorBufferSession(buffer)
  return function insert(text: string) {
    session.setSelection(0)
    session.applyText(text)
    workspace.updateDocumentSnapshot(uri, { ...source(), edits: null, logicalRevisionCount: 1 })
  }
}

test.each([false, true])(
  'a late reference reply follows the open text of a caller in another pane (mirror=%s)',
  async (mirror) => {
    using f = await setup(mirror)
    using search = referenceSearch(f)
    const insert = await openCaller(f)
    insert(' ')
    search.start()
    insert('x + ')
    expect(search.release(1)).toBe(true)
    expect(f.host.showReferences).toHaveBeenLastCalledWith([declaration])

    // A save only brings the index up to the text the server already had.
    search.start()
    await refresh(f, 'x +  old()')
    expect(search.release(5)).toBe(true)
    expect(f.host.showReferences).toHaveBeenLastCalledWith([
      declaration,
      { ...declaration, path: other, column: 6, before: 'x +  ', after: '()' },
    ])
  },
)
