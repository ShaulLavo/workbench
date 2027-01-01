import { act } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import type { Editor } from '@singapore-editor/dom'
import { createLanguageServerAdapterPlugin, LspConnectionPool } from '@singapore-editor/lsp/editor'
import { cleanupMounted, mount } from '../../tests/mount'
import { CodeEditor } from '../index'
import { LanguageProject } from '../lsp/project'
import type { ProjectReference } from '../lsp/project-host'
import { projectDocuments } from './lsp-fixture'

const main = 'main.ts'
const caller = 'calls.ts'
const word = 'old'
const hangCap = { timeout: 20_000 }

vi.setConfig({ testTimeout: 30_000 })
afterEach(cleanupMounted)

interface Packet {
  readonly id?: number
  readonly method: string
  readonly params?: {
    readonly textDocument?: { readonly uri: string; readonly text?: string }
    readonly contentChanges?: readonly { readonly text: string }[]
  }
}

/** Answers from the text it has received so far, and sends the reference reply on request. */
function server() {
  const texts = new Map<string, string>()
  const listeners = new Set<(message: string) => void>()
  let answer: (() => void) | undefined
  function locations() {
    return Array.from(texts, ([uri, text]) => {
      const character = text.indexOf(word)
      return {
        uri,
        range: { start: { line: 0, character }, end: { line: 0, character: character + 3 } },
      }
    })
  }
  function receive({ id, method, params }: Packet) {
    const uri = params?.textDocument?.uri
    const text = params?.textDocument?.text ?? params?.contentChanges?.at(-1)?.text
    if (uri && text !== undefined) texts.set(uri, text)
    if (id === undefined) return
    const reply = (result: unknown) => {
      for (const listener of listeners) listener(JSON.stringify({ jsonrpc: '2.0', id, result }))
    }
    if (method === 'textDocument/references') {
      const result = locations()
      answer = () => reply(result)
      return
    }
    const textDocumentSync = { openClose: true, change: 1 }
    const capabilities = { textDocumentSync, referencesProvider: true }
    queueMicrotask(() => reply(method === 'initialize' ? { capabilities } : null))
  }
  return {
    texts,
    async reply() {
      await vi.waitFor(() => expect(answer).toBeDefined(), hangCap)
      await act(async () => answer?.())
      answer = undefined
    },
    transport: {
      send: (data: string) => receive(JSON.parse(data) as Packet),
      subscribe: (listener: (message: string) => void) => void listeners.add(listener),
      unsubscribe: (listener: (message: string) => void) => void listeners.delete(listener),
      onDidClose: () => () => {},
      close: () => listeners.clear(),
    },
  }
}

async function setup(mirror: boolean) {
  const f = projectDocuments([
    [main, 'old'],
    [caller, 'old()'],
  ])
  const { docs } = f
  const remote = server()
  const editors = new Map<string, Editor>()
  const shown = vi.fn<(entries: readonly ProjectReference[]) => void>()
  const project = new LanguageProject({
    root: '/src',
    store: mirror ? f.worker : undefined,
    policy: { isSource: (path) => path.endsWith('.ts') },
    host: {
      docs,
      activeView: () => main,
      currentPath: () => main,
      visiblePaths: () => [main, caller],
      sessionFor: () => undefined,
      openLocation() {},
      showDrafts() {},
      showReferences: shown,
    },
  })
  await project.files.start()
  const pool = new LspConnectionPool()
  const pane = (path: string) => {
    docs.retain(path)
    const plugin = project.plugin(path, (bindings) =>
      createLanguageServerAdapterPlugin({
        ...bindings,
        name: 'fixture',
        rootUri: 'file:///src',
        createTransport: () => remote.transport,
        connectionProvider: pool.provider('folder'),
        onConnected: ({ client }) => project.setClient(client),
      }),
    )
    return (
      <CodeEditor
        key={path}
        adapter={docs.adapter}
        documentId={path}
        path={path}
        highlighting={false}
        extraPlugins={[plugin]}
        onAttached={(editor) => void editors.set(path, editor)}
      />
    )
  }
  mount(<>{[main, caller].map(pane)}</>)
  await act(() => vi.waitFor(() => expect(remote.texts.size).toBe(2), hangCap))
  return {
    type(path: string) {
      const editor = editors.get(path)!
      editor.setSelection(0)
      editor.insertText(' ')
    },
    /** Returns where each shown hit is. A hit that points at other text fails the test. */
    async search(type: () => void) {
      await act(async () => {
        type()
        expect(editors.get(main)!.dispatchCommand('editor.action.goToReferences')).toBe(true)
      })
      await remote.reply()
      const hits = shown.mock.lastCall![0]
      expect(hits.map((hit) => hit.match)).toEqual(hits.map(() => word))
      // Either pane can open first, which sets the order of the reply.
      return hits.map((hit) => `${hit.path}:${hit.column}`).toSorted()
    },
    [Symbol.dispose]() {
      cleanupMounted()
      project.dispose()
      pool.dispose()
      f[Symbol.dispose]()
    },
  }
}

test.each([false, true])(
  'searching right after an edit keeps the hits in every file the server read (mirror=%s)',
  async (mirror) => {
    using f = await setup(mirror)
    expect(await f.search(() => f.type(main))).toEqual(['calls.ts:1', 'main.ts:2'])
    // Edits reach the server in order, and the request follows the one in the current file.
    const callerFirst = () => [caller, main].forEach(f.type)
    expect(await f.search(callerFirst)).toEqual(['calls.ts:2', 'main.ts:3'])
  },
)

test.each([false, true])(
  'a file with an edit that missed the request is left out until the next search (mirror=%s)',
  async (mirror) => {
    using f = await setup(mirror)
    expect(await f.search(() => f.type(caller))).toEqual(['main.ts:1'])
    expect(await f.search(() => {})).toEqual(['calls.ts:2', 'main.ts:1'])
    const callerLast = () => [main, caller].forEach(f.type)
    expect(await f.search(callerLast)).toEqual(['main.ts:2'])
    expect(await f.search(() => {})).toEqual(['calls.ts:3', 'main.ts:2'])
  },
)
