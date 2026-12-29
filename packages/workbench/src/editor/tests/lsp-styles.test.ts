import { DEFAULT_MAX_ANALYSIS_BYTES } from '../utils/large-file'
import { expect, test, vi } from 'vitest'
import { createEditorBufferSession } from '@singapore-editor/core'
import { loadDocumentDraft } from '../utils/draft-store'
import { references } from '../lsp/locations'
import { documentUri, fixture } from './lsp-fixture'
const vite = '{"devDependencies":{"vite":"^8"}}'
const style = 'src/style.css'
const styleTypes = 'src/style.d.css.ts'
const config = 'tsconfig.json'
const configText = '{ "compilerOptions": { "strict": true }, "include": ["src"] }\n'
const projected = {
  compilerOptions: { strict: true, allowArbitraryExtensions: true },
  include: ['src'],
}

test('Vite gets side-effect declarations for plain local CSS only in the worker', async () => {
  using f = fixture([
    [config, configText],
    ['package.json', vite],
    ['src/main.ts', "import './style.css'"],
    [style, 'body {}'],
    ['src/card.module.css', ''],
    ['src/node_modules/lib/base.css', ''],
    ['bad\\path.css', ''],
    ['src/theme.scss', ''],
  ])
  using reads = vi.spyOn(f.workspace, 'read')
  await f.files.start()
  expect(f.worker.values.get('/' + styleTypes)).toBe('export {}')
  expect(f.worker.values.size).toBe(4)
  expect(reads).toHaveBeenCalledTimes(3)
  expect(JSON.parse(f.worker.values.get('/' + config)!)).toEqual(projected)
  expect(f.files.indexed(config)).toBe(configText)
  expect(f.files.path(documentUri(config))).toBeUndefined()
  expect((await f.workspace.read(config))?.text).toBe(configText)
  expect(f.files.sources()).toEqual(['src/main.ts'])
  expect(f.files.path(documentUri(styleTypes))).toBeUndefined()
  expect(f.files.indexed(styleTypes)).toBeUndefined()
  expect(await f.workspace.list()).not.toContain(styleTypes)
  expect(f.docs.snapshots()).toEqual([])
})

test('a Vite stylesheet follows creation, removal, restoration and real types', async () => {
  const typed = 'export const color: string'
  using f = fixture([
    [config, configText],
    ['package.json', '{"dependencies":{"vite":"^8"}}'],
    [style, ''],
    [styleTypes, typed],
  ])
  const paths = new Set([config, 'package.json'])
  f.workspace.list = async () => Array.from(paths)
  const refresh = async () => {
    await f.docs.sync()
    await f.files.load()
  }
  await refresh()
  expect(f.worker.values.get('/' + config)).toBe(configText)
  paths.add(style)
  await refresh()
  expect(f.worker.values.get('/' + styleTypes)).toBe('export {}')
  paths.add(styleTypes)
  await refresh()
  expect(f.files.path(documentUri(styleTypes))).toBe(styleTypes)
  expect(f.worker.values.get('/' + styleTypes)).toBe(typed)
  expect(f.worker.values.get('/' + config)).toBe(configText)
  paths.delete(styleTypes)
  await refresh()
  expect(f.files.path(documentUri(styleTypes))).toBeUndefined()
  expect(f.worker.values.get('/' + styleTypes)).toBe('export {}')
  paths.delete(style)
  await refresh()
  expect(f.worker.values.has('/' + styleTypes)).toBe(false)
  expect(f.worker.values.get('/' + config)).toBe(configText)
  paths.add(style)
  await refresh()
  expect(f.worker.values.get('/' + styleTypes)).toBe('export {}')
})

test('source handoff reuses an unchanged stylesheet opt-out', async () => {
  const optOut = '{"compilerOptions":{"allowArbitraryExtensions":false}}'
  const source = 'src/main.ts'
  using f = fixture([
    [config, optOut],
    ['package.json', vite],
    [style, ''],
    [source, 'export const value = 1'],
  ])
  await f.files.start()
  f.docs.retain(source)
  const draft = (await loadDocumentDraft(f.docs.adapter, source))!
  const editor = createEditorBufferSession(draft.buffer)
  using parse = vi.spyOn(JSON, 'parse')
  editor.setSelection(0)
  editor.applyText('// edit\n')
  f.files.attachmentChanged(source)
  expect(f.worker.values.get('/' + source)).toContain('// edit')
  expect(f.worker.values.has('/' + styleTypes)).toBe(false)
  expect(parse).not.toHaveBeenCalledWith(vite)
  expect(parse).not.toHaveBeenCalledWith(optOut)
})

test('only a root Vite dependency enables CSS, including unsaved manifest edits', async () => {
  const path = 'package.json'
  using f = fixture([
    [config, configText],
    [path, '{"scripts":{"dev":"vite"}}'],
    ['nested/package.json', vite],
    [style, ''],
  ])
  await f.files.start()
  const generated = '/' + styleTypes
  expect(f.worker.values.has(generated)).toBe(false)
  f.docs.retain(path)
  const draft = (await loadDocumentDraft(f.docs.adapter, path))!
  const editor = createEditorBufferSession(draft.buffer)
  using reads = vi.spyOn(f.workspace, 'read')
  using listings = vi.spyOn(f.workspace, 'list')
  editor.setSelection(0, draft.buffer.getTextSnapshot().length)
  editor.applyText(vite)
  f.files.flush(path)
  expect(f.worker.values.get(generated)).toBe('export {}')
  editor.setSelection(0)
  editor.applyText('!')
  f.files.flush(path)
  expect(f.worker.values.has(generated)).toBe(false)
  editor.undo()
  f.files.flush(path)
  expect(f.worker.values.get(generated)).toBe('export {}')
  expect(reads).not.toHaveBeenCalled()
  expect(listings).not.toHaveBeenCalled()
  await f.files.load()
  expect(f.worker.values.get(generated)).toBe('export {}')
  f.docs.discard(path)
  await f.files.load()
  expect(f.worker.values.has(generated)).toBe(false)
  f.disk.set(path, vite)
  await f.docs.sync()
  await f.files.load()
  expect(f.worker.values.get(generated)).toBe('export {}')
})

test('a manifest edit while loading cannot seed a partial workspace', async () => {
  const path = 'package.json'
  using f = fixture([
    [config, configText],
    ['main.ts', "import './src/style.css'"],
    [path, ''],
    [style, ''],
  ])
  f.docs.retain(path)
  const draft = (await loadDocumentDraft(f.docs.adapter, path))!
  const startup = f.files.start()
  createEditorBufferSession(draft.buffer).applyText(vite)
  f.files.flush(path)
  expect(f.worker.values.size).toBe(0)
  await startup
  expect(f.worker.values.get('/' + path)).toBe(vite)
  expect(f.worker.values.get('/' + styleTypes)).toBe('export {}')
  expect(f.worker.values.has('/main.ts')).toBe(true)
})

test('the Vite fallback never overrides project declarations or additional configs', async () => {
  const types = "declare module '*.css' { export const color: string }"
  for (const [path, text] of [
    ['src/env.d.ts', types],
    ['node_modules/vite/client.d.ts', types],
    ['src/style.css.d.ts', 'export const color:string'],
    ['src/data.d.bin.ts', 'export default 42'],
    ['src/large.d.ts', ' '.repeat(DEFAULT_MAX_ANALYSIS_BYTES + 1)],
    ['nested/tsconfig.json', '{}'],
    ['src/jsconfig.json', '{}'],
    ['tsconfig.node.json', '{}'],
  ] as const) {
    using f = fixture([
      [config, configText],
      ['package.json', vite],
      [style, ''],
      [path, text],
    ])
    await f.files.start()
    expect(f.worker.values.has('/' + styleTypes)).toBe(false)
    expect(f.worker.values.get('/' + config)).toBe(configText)
  }
})

test('only a plain root config that permits arbitrary extensions can opt in', async () => {
  for (const text of [
    undefined,
    '{ invalid',
    '{"extends":"./base.json"}',
    '{"references":[]}',
    '{"compilerOptions":{"allowArbitraryExtensions":false}}',
    '{"compilerOptions":{"moduleSuffixes":[".native",""]}}',
    '{"compilerOptions":{"rootDirs":["src","generated"]}}',
    '{"compilerOptions":null}',
    '{"compilerOptions":{"allowArbitraryExtensions":"yes"}}',
    '[]',
  ]) {
    const input: [string, string][] = [
      ['package.json', vite],
      [style, ''],
    ]
    if (text !== undefined) input.push([config, text])
    using f = fixture(input)
    await f.files.start()
    expect(f.worker.values.get('/' + config)).toBe(text)
    expect(f.worker.values.has('/' + styleTypes)).toBe(false)
  }
})

test('an unsaved tsconfig can withdraw and restore CSS without rewriting the draft', async () => {
  using f = fixture([
    [config, configText],
    ['package.json', vite],
    [style, ''],
  ])
  await f.files.start()
  f.docs.retain(config)
  const draft = (await loadDocumentDraft(f.docs.adapter, config))!
  const editor = createEditorBufferSession(draft.buffer)
  function replace(text: string) {
    editor.setSelection(0, draft.buffer.getTextSnapshot().length)
    editor.applyText(text)
    f.files.flush(config)
  }
  const explicit = '{ "compilerOptions": { "allowArbitraryExtensions": false } }'
  replace(explicit)
  expect(f.worker.values.has('/' + styleTypes)).toBe(false)
  expect(f.worker.values.get('/' + config)).toBe(explicit)
  expect(f.files.path(documentUri(config))).toBe(config)
  const enabled = explicit.replace('false', 'true')
  replace(enabled)
  expect(f.worker.values.get('/' + styleTypes)).toBe('export {}')
  expect(f.worker.values.get('/' + config)).toBe(enabled)
  const changed = '{ "include": ["src"] }'
  replace(changed)
  expect(JSON.parse(f.worker.values.get('/' + config)!)).toEqual({
    compilerOptions: { allowArbitraryExtensions: true },
    include: ['src'],
  })
  expect(f.files.indexed(config)).toBe(changed)
  expect(f.docs.exportText(config)).toBe(changed)
  expect((await f.workspace.read(config))?.text).toBe(configText)
  expect(Array.from(f.docs.dirty.getSnapshot())).toEqual([config])
})

test('a deleted stylesheet with a retained draft stays missing from imports', async () => {
  using f = fixture([
    [config, configText],
    ['package.json', vite],
    [style, 'body {}'],
  ])
  await f.files.start()
  f.docs.retain(style)
  const draft = (await loadDocumentDraft(f.docs.adapter, style))!
  createEditorBufferSession(draft.buffer).applyText('/* local */')
  const current = f.docs.exportText(style)
  f.workspace.list = async () => [config, 'package.json']
  await f.docs.sync()
  await f.files.load()
  expect(f.worker.values.has('/' + styleTypes)).toBe(false)
  expect(f.worker.values.get('/' + config)).toBe(configText)
  expect(f.docs.exportText(style)).toBe(current)
  expect(f.docs.dirty.getSnapshot().has(style)).toBe(true)
})

test('Vite CSS types yield to real sibling sources and return when the source is removed', async () => {
  const source = 'export const color = "red"'
  const siblings = [
    'src/style.css.ts',
    'src/style.css.tsx',
    'src/style.css.js',
    'src/style.css.jsx',
    'src/style.d.css.tsx',
    'src/style.d.css.js',
    'src/style.d.css.jsx',
  ]
  const entries: [string, string][] = [
    [config, configText],
    ['package.json', vite],
    [style, ''],
    ['src/other.css', ''],
  ]
  for (const path of siblings) entries.push([path, source])
  using f = fixture(entries)
  const paths = new Set([style, config, 'package.json'])
  f.workspace.list = async () => Array.from(paths)
  const refresh = async () => {
    await f.docs.sync()
    await f.files.load()
  }
  await refresh()
  for (const path of siblings) {
    paths.add(path)
    await refresh()
    expect(f.worker.values.get('/' + path)).toBe(source)
    expect(f.worker.values.has('/' + styleTypes)).toBe(false)
    expect(f.worker.values.get('/' + config)).toBe(configText)
    paths.delete(path)
    await refresh()
    expect(f.worker.values.has('/' + path)).toBe(false)
    expect(f.worker.values.get('/' + styleTypes)).toBe('export {}')
    expect(JSON.parse(f.worker.values.get('/' + config)!)).toEqual(projected)
  }
  paths.delete(style)
  paths.add('src/style.css.ts')
  paths.add(style)
  paths.add('src/other.css')
  await refresh()
  expect(f.worker.values.has('/' + styleTypes)).toBe(false)
  expect(f.worker.values.get('/src/other.d.css.ts')).toBe('export {}')
})

test('only a definition can open the current stylesheet behind a worker declaration', async () => {
  const sheet = 'src/blue (2)#style.css'
  const generated = 'src/blue (2)#style.d.css.ts'
  using f = fixture([
    [config, configText],
    ['package.json', vite],
    [sheet, 'body {}'],
    [generated, 'export const color: string'],
  ])
  const paths = new Set([config, 'package.json', sheet])
  f.workspace.list = async () => Array.from(paths)
  await f.docs.sync()
  await f.files.load()
  const start = { line: 3, character: 7 }
  const target = { path: generated, uri: documentUri(generated), range: { start, end: start } }
  const first = { path: sheet, line: 1, column: 1 }
  expect(f.files.navigation(target)).toEqual(first)
  expect(f.files.navigation(target, 'definition')).toEqual(first)
  expect(f.files.navigation(target, 'references')).toBeUndefined()
  expect(f.files.navigation(target, 'typeDefinition')).toBeUndefined()
  expect(f.files.navigation(target, 'implementation')).toBeUndefined()
  expect(f.files.navigation({ ...target, uri: documentUri(sheet) })).toBeUndefined()
  expect(f.files.navigation({ ...target, uri: documentUri('src/missing.css') })).toBeUndefined()
  expect(f.files.navigation({ ...target, uri: documentUri(styleTypes) })).toBeUndefined()
  expect(f.files.navigation({ ...target, uri: 'file://host/' + generated })).toBeUndefined()
  expect(f.files.path(target.uri)).toBeUndefined()
  expect(f.files.indexed(generated)).toBeUndefined()
  expect(references(f.docs, f.files, [target])).toEqual([])

  paths.delete(sheet)
  await f.docs.sync()
  expect(f.files.navigation(target)).toBeUndefined()
  await f.files.load()
  expect(f.files.navigation(target)).toBeUndefined()
  paths.add(sheet)
  paths.add(generated)
  await f.docs.sync()
  await f.files.load()
  expect(f.files.navigation(target)).toEqual({ path: generated, line: 4, column: 8 })
})
