import { expect, test, vi } from 'vitest'
import { createEditorBufferSession } from '@singapore-editor/core'
import { arrayLspLineStarts, LspWorkspace } from '@singapore-editor/lsp'
import { loadDocumentDraft } from '../utils/draft-store'
import { references } from '../lsp/locations'
import { documentUri, fixture } from './lsp-fixture'
import { DEFAULT_MAX_ANALYSIS_BYTES } from '../utils/large-file'
test('the project uses the editor cutoff, retains declarations and ignores dependency bodies', async () => {
  using f = fixture([
    ['src/signal.ts', 'const x=1'],
    ['src/test.jsx', '<span/>'],
    ['src/big.ts', 'a'.repeat(DEFAULT_MAX_ANALYSIS_BYTES + 1)],
    ['src/odd.txt', 'not source'],
    ['types/env.d.ts', 'declare const env:string;'],
    ['node_modules/dep/index.d.ts', 'export const v:1'],
    ['node_modules/dep/bundle.js', 'throw new Error()'],
    ['package.json', '{}'],
  ])
  await f.files.load()
  const sources = f.files.sources()
  sources.sort()
  expect(sources).toEqual(['src/signal.ts', 'src/test.jsx'])
  expect(f.files.skipped).toBe(1)
  expect(f.files.indexed('src/big.ts')).toBeUndefined()
  expect(f.worker.values.get('/node_modules/dep/index.d.ts')).toContain('export const')
  expect(f.worker.values.has('/node_modules/dep/bundle.js')).toBe(false)
  expect(f.files.path('file:///outside.ts')).toBeUndefined()
  expect(f.files.path('file:///src/signal.ts')).toBe('src/signal.ts')
})

test.each([
  ['{"old": 1}', 0, 2],
  ['{\n  "old": 1\n}', 1, 3],
] as const)(
  'references in mirrored JSON keep editor columns for %s',
  async (text, line, character) => {
    const path = 'data.json'
    using f = fixture([[path, '\uFEFF' + text]])
    await f.files.load()
    const mirrored = f.worker.values.get('/' + path)!
    const column = mirrored.split('\n')[line]!.indexOf('old')
    const range = { start: { line, character: column }, end: { line, character: column + 3 } }
    const target = { path, uri: documentUri(path), range }
    const hit = { line: line + 1, column: character + 1, match: 'old' }
    expect.soft(references(f.docs, f.files, [target])).toMatchObject([hit])
    f.docs.retain(path)
    await loadDocumentDraft(f.docs.adapter, path)
    expect(references(f.docs, f.files, [target])).toMatchObject([hit])
  },
)

test('typing sends no second full document until handoff and references use live UTF-16 positions', async () => {
  using f = fixture()
  await f.files.load()
  f.docs.retain('main.ts')
  const entry = (await loadDocumentDraft(f.docs.adapter, 'main.ts'))!
  const session = createEditorBufferSession(entry.buffer)
  session.setSelection(0)
  using copies = vi.spyOn(entry.buffer, 'materializeFullText')
  using sends = vi.spyOn(f.worker, 'upsertWorkspaceFiles')
  session.applyText('// 🪐')
  session.applyText('\n')
  session.applyText('  ')
  expect(copies).not.toHaveBeenCalled()
  expect(sends).not.toHaveBeenCalled()
  const uri = documentUri('main.ts')
  const range = { start: { line: 1, character: 15 }, end: { line: 1, character: 16 } }
  const target = { path: 'main.ts', uri, range }
  const workspace = new LspWorkspace()
  const { revision, segment } = entry.buffer.getDocumentSyncPoint()
  const textSnapshot = entry.buffer.getTextSnapshot()
  const { attachment } = workspace.openDocumentSnapshot({
    uri,
    languageId: 'typescript',
    sourceRevision: revision,
    sourceSegment: segment,
    textSnapshot,
    lineStarts: arrayLspLineStarts([0, textSnapshot.lineStart(1)]),
  })
  expect(references(f.docs, f.files, [target], workspace)).toEqual([
    {
      path: 'main.ts',
      line: 2,
      column: 16,
      match: 'n',
      before: 'export const ',
      after: ' = 1',
    },
  ])
  f.files.flush('main.ts')
  f.files.flush('main.ts')
  expect(sends).toHaveBeenCalledTimes(1)
  expect(f.worker.values.get('/main.ts')).toBe('// 🪐\n  export const n = 1')
  session.applyText(' ')
  expect(references(f.docs, f.files, [target], workspace)).toEqual([])
  workspace.closeDocument(attachment)
})

test('reconciliation keeps dirty text and discard adopts the competing disk version', async () => {
  using f = fixture()
  const path = 'main.ts'
  f.docs.retain(path)
  const draft = (await loadDocumentDraft(f.docs.adapter, path))!
  createEditorBufferSession(draft.buffer).applyText('// local\n')
  await f.files.load()
  expect(f.files.indexed(path)).toContain('// local')
  f.disk.set(path, 'export const other = 42')
  await f.docs.sync()
  await f.files.load()
  expect(draft.conflict).toBeDefined()
  expect(f.files.indexed(path)).toContain('// local')
  f.docs.discard(path)
  await f.files.load()
  expect(f.worker.values.get('/' + path)).toBe('export const other = 42')
})

test('an older read cannot replace a newly published project or publish after disposal', async () => {
  using f = fixture()
  const read = f.workspace.read
  const deferred = Promise.withResolvers<Awaited<ReturnType<typeof read>>>()
  const stale = { text: 'outdated', byteLength: 8, revision: 'old' }
  f.workspace.read = () => deferred.promise
  const earlier = f.files.load()
  f.workspace.read = read
  await f.files.load()
  deferred.resolve(stale)
  await earlier
  expect(f.files.indexed('main.ts')).toBe('export const n = 1')
  const closed = Promise.withResolvers<Awaited<ReturnType<typeof read>>>()
  f.workspace.read = () => closed.promise
  const pending = f.files.load()
  f.files.dispose()
  closed.resolve(stale)
  await pending
  expect(f.worker.values.get('/main.ts')).toBe('export const n = 1')
})

test('startup follows a superseding refresh without waiting for an obsolete file read', async () => {
  using f = fixture()
  const read = f.workspace.read
  const original = Promise.withResolvers<Awaited<ReturnType<typeof read>>>()
  f.workspace.read = () => original.promise
  const started = f.files.start()
  expect(f.files.reconciling).toBe(true)
  f.workspace.read = read
  await f.files.load()
  await started
  expect(f.files.reconciling).toBe(false)
  expect(f.worker.values.get('/main.ts')).toContain('export const')
  original.resolve(undefined)
})

test('the project becomes stale at the start of a delayed listing and cannot omit the new caller', async () => {
  using f = fixture()
  await f.files.start()
  const before = f.files.changed.getSnapshot()
  const list = Promise.withResolvers<string[]>()
  f.workspace.list = () => list.promise
  const work = f.docs.sync()
  expect(f.files.reconciling).toBe(true)
  expect(f.files.changed.getSnapshot()).toBeGreaterThan(before)
  const read = f.workspace.read
  const caller = 'import { n } from "./main"; console.log(n)'
  f.workspace.read = async (path) =>
    path === 'new.ts' ? { text: caller, byteLength: caller.length, revision: 'new' } : read(path)
  list.resolve(['main.ts', 'new.ts'])
  await work
  expect(f.files.reconciling).toBe(true)
  await f.files.load()
  expect(f.files.reconciling).toBe(false)
  expect(f.worker.values.get('/new.ts')).toBe(caller)
})

test('unsaved config reaches the worker without detaching or saving the second pane', async () => {
  using f = fixture([['tsconfig.json', '{}']])
  await f.files.start()
  const path = 'tsconfig.json'
  f.docs.retain(path)
  const entry = (await loadDocumentDraft(f.docs.adapter, path))!
  const session = createEditorBufferSession(entry.buffer)
  session.setSelection(1)
  const done = Promise.withResolvers<void>()
  const off = f.files.changed.subscribe(() => {
    if (!f.files.reconciling && f.worker.values.get('/' + path)?.includes('checkJs')) done.resolve()
  })
  try {
    session.applyText('"compilerOptions":{"checkJs":true}')
    expect(f.files.reconciling).toBe(true)
    await done.promise
    expect(f.files.indexed(path)).toBe('{"compilerOptions":{"checkJs":true}}')
    expect((await f.workspace.read(path))?.text).toBe('{}')
  } finally {
    off()
  }
})

test('a failed retained read lets other files initialize and a refresh repairs the project', async () => {
  using f = fixture([
    ['main.ts', 'export const x=1'],
    ['notes.md', 'Hello'],
  ])
  f.docs.retain('notes.md')
  await loadDocumentDraft(f.docs.adapter, 'notes.md')
  const read = f.workspace.read
  f.workspace.read = async (path) => {
    if (path === 'notes.md') throw new Error('notes.md is binary')
    return read(path)
  }
  await expect(f.docs.sync()).rejects.toThrow('notes.md')
  await f.files.start()
  expect(f.files.incomplete).toBe(true)
  expect(f.files.reconciling).toBe(false)
  expect(f.files.sources()).toEqual(['main.ts'])
  f.workspace.read = read
  await f.docs.sync()
  await f.files.load()
  expect(f.files.incomplete).toBe(false)
})

test('a rejected tree listing leaves the last known project usable but unconfirmed', async () => {
  using f = fixture()
  await f.files.start()
  const list = f.workspace.list
  f.workspace.list = async () => {
    throw new Error('listing failed')
  }
  await expect(f.docs.sync()).rejects.toThrow('listing failed')
  await f.files.load()
  expect(f.files.incomplete).toBe(true)
  expect(f.files.reconciling).toBe(false)
  expect(f.files.sources()).toEqual(['main.ts'])
  f.workspace.list = list
  await f.docs.sync()
  await f.files.load()
  expect(f.files.incomplete).toBe(false)
})

test('a live draft can enter and leave analysis without detaching', async () => {
  const path = 'other.ts'
  const big = 'a'.repeat(DEFAULT_MAX_ANALYSIS_BYTES + 1)
  using f = fixture([
    ['main.ts', 'export {}'],
    [path, big],
  ])
  await f.files.start()
  f.docs.retain(path)
  const draft = (await loadDocumentDraft(f.docs.adapter, path))!
  const editor = createEditorBufferSession(draft.buffer)
  expect(f.files.skipped).toBe(1)
  editor.setSelection(0, big.length)
  editor.applyText('export const other=42')
  expect(f.files.sources()).toContain(path)
  expect(f.worker.values.get('/' + path)).toBe('export const other=42')
  expect(f.files.skipped).toBe(0)
  editor.undo()
  expect(f.files.sources()).not.toContain(path)
  expect(f.worker.values.has('/' + path)).toBe(false)
  expect(f.files.skipped).toBe(1)
})

test('multibyte text over the UTF-8 limit stays out even when it has fewer UTF-16 units', async () => {
  using f = fixture([['main.ts', '界'.repeat(710_000)]])
  await f.files.start()
  expect(f.files.sources()).toEqual([])
  expect(f.files.skipped).toBe(1)
})

test('a clean source attachment updates project membership without republishing text', async () => {
  using f = fixture()
  await f.files.start()
  using write = vi.spyOn(f.worker, 'upsertWorkspaceFiles')
  const before = f.files.changed.getSnapshot()
  f.files.attachmentChanged('README.md')
  expect(f.files.changed.getSnapshot()).toBe(before)
  f.files.attachmentChanged('main.ts')
  expect(f.files.changed.getSnapshot()).toBeGreaterThan(before)
  expect(write).not.toHaveBeenCalled()
})

test('normalized text can still fit the analysis cutoff when the disk copy was larger', async () => {
  using f = fixture()
  f.workspace.read = async () => ({
    text: 'normalized',
    byteLength: DEFAULT_MAX_ANALYSIS_BYTES + 1,
    revision: '1',
  })
  await f.files.start()
  expect(f.files.indexed('main.ts')).toBe('normalized')
})

test('the mirror receives normalized text up to the UTF-8 analysis limit', async () => {
  using f = fixture([
    ['fits.ts', '界\r\n'],
    ['cr.ts', '界\r'],
    ['separator.ts', '界\u2028'],
    ['large.ts', '界!\r\n'],
  ])
  Object.assign(f.docs.adapter, { maxAnalysisBytes: 4 })
  await f.files.start()
  expect(f.files.indexed('fits.ts')).toBe('界\n')
  expect(f.worker.values.get('/fits.ts')).toBe('界\n')
  expect(f.worker.values.get('/cr.ts')).toBe('界\n')
  expect(f.worker.values.has('/separator.ts')).toBe(false)
  expect(f.files.skipped).toBe(2)
  expect(f.worker.values.has('/large.ts')).toBe(false)
})

test('metadata goes to the backing store but never gets a live source URI', async () => {
  const manifest = JSON.stringify({ description: 'first\u2028second' })
  using f = fixture([
    ['tsconfig.json', '{}'],
    ['package.json', manifest],
    ['source.ts', 'export {}'],
  ])
  await f.files.start()
  expect(f.worker.values.get('/package.json')).toBe(manifest)
  expect(f.worker.values.get('/tsconfig.json')).toBe('{}')
  expect(f.files.liveUri('tsconfig.json')).toBeNull()
  expect(f.files.liveUri('source.ts')).toBe('file:///source.ts')
})

test('the adapter analysis limit applies to disk reads and both directions of a draft edit', async () => {
  using f = fixture([
    ['small.ts', 'one'],
    ['large.ts', 'four'],
  ])
  Object.assign(f.docs.adapter, { maxAnalysisBytes: 3 })
  await f.files.start()
  expect(f.files.sources()).toEqual(['small.ts'])
  f.docs.retain('small.ts')
  const draft = (await loadDocumentDraft(f.docs.adapter, 'small.ts'))!
  const view = createEditorBufferSession(draft.buffer)
  view.applyText('x')
  expect(f.files.sources()).toEqual([])
  await f.files.load()
  expect(f.files.sources()).toEqual([])
  view.undo()
  expect(f.files.sources()).toEqual(['small.ts'])
})

test('a recovered draft loaded after startup reaches the backing store without typing', async () => {
  using f = fixture()
  await f.files.start()
  const path = 'main.ts'
  const disk = (await f.workspace.read(path))!
  const text = '// unsaved prefix\n' + disk.text
  f.workspace.read = async () => ({
    ...disk,
    recoveredDraft: { text, baseRevision: disk.revision },
  })
  f.docs.retain(path)
  await loadDocumentDraft(f.docs.adapter, path)
  f.files.attachmentChanged(path)
  f.files.attachmentChanged(path)
  expect(f.worker.values.get('/' + path)).toBe(text)
  expect(f.files.indexed(path)).toBe(text)
})

test.each([{ missing: true, revision: 'old' }, { revision: undefined }])(
  'a missing listed source leaves the project incomplete until refresh %o',
  async (absent) => {
    using f = fixture()
    await f.files.start()
    const read = f.workspace.read
    f.workspace.read = async () => ({ text: '', byteLength: 0, ...absent })
    await f.files.load()
    expect(f.files.incomplete).toBe(true)
    expect(f.files.sources()).toEqual([])
    expect(f.worker.values.has('/main.ts')).toBe(false)
    f.workspace.read = read
    await f.files.load()
    expect(f.files.incomplete).toBe(false)
    expect(f.files.sources()).toEqual(['main.ts'])
  },
)

test.each([70, 71, 72])(
  'reference excerpts keep whole emoji %i UTF-16 units from each edge of the match',
  async (gap) => {
    const before = 'a'.repeat(gap - 3) + '*/ '
    const after = '() /*' + 'b'.repeat(gap - 5)
    const prefix = '/*🪐' + before
    const path = 'calls.ts'
    using f = fixture([[path, prefix + 'old' + after + '🪐*/']])
    await f.files.load()
    const start = { line: 0, character: prefix.length }
    const end = { line: 0, character: start.character + 3 }
    const target = { path, uri: documentUri(path), range: { start, end } }
    const emoji = gap === 70 ? '🪐' : ''
    expect(references(f.docs, f.files, [target])).toEqual([
      {
        path,
        line: 1,
        column: prefix.length + 1,
        before: emoji + before,
        match: 'old',
        after: after + emoji,
      },
    ])
  },
)
