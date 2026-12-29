import { afterEach, beforeEach, expect, vi, test } from 'vitest'
import { createSubscribable } from '../../core'
import { createEditorTextBuffer, type SemanticTokenPayload } from '@singapore-editor/core'
import {
  arrayLspLineStarts,
  LspClient,
  LspWorkspace,
  type LspPreparedDocumentSource,
  type LspTransportHandler,
} from '@singapore-editor/lsp'
import type { LanguageServerSemanticTokensOptions } from '@singapore-editor/lsp/editor'
import type { WorkbenchLspBindings } from '../lsp/bridge'
import { bindLspDocumentPaths } from '../lsp/document-path'
import { LanguageProject } from '../lsp/project'
import { documentUri, projectDocuments } from './lsp-fixture'
import { semanticCapabilities, semanticRanges } from '../lsp/semantic'

const path = 'src/sky.ts'
const uri = documentUri(path)
const source = '// 🌤\nconst sky = 1\nsky'
const start = source.indexOf('const')
const end = source.indexOf('\n', start)
const demand = { documentId: path, textVersion: 17, start, end }
const tokens = { data: [1, 6, 3, 1, 1] }
const legend = { tokenTypes: ['variable', 'variable'], tokenModifiers: ['readonly'] }
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))
const cleanups: (() => void)[] = []
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})
afterEach(() => {
  const pending = cleanups.splice(0)
  pending.reverse()
  for (const release of pending) release()
  vi.useRealTimers()
})

async function advance() {
  vi.runOnlyPendingTimers()
  await settle()
}

// Use the same JSON-RPC client as the pooled worker, but choose when each reply arrives.
async function server() {
  const workspace = new LspWorkspace()
  const client = new LspClient({ workspace, capabilities: semanticCapabilities })
  cleanups.push(() => client.disconnect())
  const sent: { id: number; method: string; params: unknown }[] = []
  let deliver!: LspTransportHandler
  const opening = client.connect({
    subscribe(handler) {
      deliver = handler
    },
    unsubscribe() {},
    send(message) {
      sent.push(JSON.parse(message))
    },
  })
  const provider = { range: true, full: true, legend }
  function reply(id: number, result: unknown) {
    deliver(JSON.stringify({ jsonrpc: '2.0', id, result }))
  }
  reply(sent[0]!.id, { capabilities: { semanticTokensProvider: provider } })
  await opening
  const textSnapshot = createEditorTextBuffer(source).getTextSnapshot()
  const { document } = workspace.openDocumentSnapshot({
    uri,
    languageId: 'typescript',
    sourceRevision: 3,
    sourceSegment: {},
    textSnapshot,
    lineStarts: arrayLspLineStarts([0, start, end + 1]),
  })
  const read = { document, isCurrent: () => true }
  const register = (
    prepare: () => LspPreparedDocumentSource | Promise<LspPreparedDocumentSource> = () => read,
  ) => workspace.registerDocumentSource({ uri, runtimeSessionId: path, prepare })
  return {
    client,
    workspace,
    sent,
    register,
    read,
    reply,
    requests: () => sent.filter(({ method }) => method.startsWith('textDocument/semanticTokens')),
    fail(id: number) {
      const error = { code: -32603, message: 'classification failed' }
      deliver(JSON.stringify({ jsonrpc: '2.0', id, error }))
    },
  }
}

function pane(client: LspClient, languageId: string | null = 'typescript') {
  const files = { changed: createSubscribable(0), reconciling: false }
  const options = semanticRanges({
    files,
    connectedClient: () => client,
    visible: () => [uri],
    sourceUri: documentUri,
  })
  return { files, ...observe(options, path, languageId) }
}

function observe(
  options: LanguageServerSemanticTokensOptions,
  documentId: string,
  languageId: string | null,
) {
  const paints: SemanticTokenPayload[] = []
  let clears = 0
  const registration = options.onLayer!(
    {
      clear() {
        clears++
      },
      push(payload) {
        paints.push(payload)
        return {
          status: 'painted',
          paintedSpans: payload.spans.length,
          projectedThroughEdits: 0,
          unresolvedTypeNames: [],
        }
      },
      dispose() {},
    },
    { documentId, languageId },
  )
  const dispose = () => registration?.dispose()
  cleanups.push(dispose)
  return {
    paints,
    dispose,
    clears: () => clears,
    ask: (request = { ...demand, documentId }) => options.onRangeNeeded!(request),
  }
}

test('range-only capabilities, UTF-16 offsets and the editor stamp survive a worker round trip', async () => {
  const { client, sent, read, register, reply, requests } = await server()
  const flatten = vi.spyOn(read.document.lineStarts, 'toArray')
  cleanups.push(() => flatten.mockRestore())
  expect(sent[0]!.params).toMatchObject({
    capabilities: {
      textDocument: {
        semanticTokens: { requests: { range: true }, augmentsSyntaxTokens: true },
      },
    },
  })
  expect(semanticCapabilities.textDocument?.semanticTokens?.requests).toEqual({ range: true })
  register()
  const view = pane(client)
  view.ask()
  await advance()
  const message = requests()[0]!
  expect(message.method).toBe('textDocument/semanticTokens/range')
  expect(message.params).toEqual({
    textDocument: { uri },
    range: { start: { line: 1, character: 0 }, end: { line: 1, character: 13 } },
  })
  reply(message.id, tokens)
  await settle()
  expect(flatten).not.toHaveBeenCalled()
  expect(view.paints).toEqual([
    {
      documentId: path,
      textVersion: demand.textVersion,
      spans: [
        {
          start: start + 6,
          end: start + 9,
          tokenType: 'variable',
          tokenModifiers: ['readonly'],
        },
      ],
    },
  ])
})

test('unmanaged sources, disabled analysis, full-only servers and disconnected clients stay silent', async () => {
  const { client, requests, register } = await server()
  const view = pane(client)
  view.ask()
  await advance()
  register()
  pane(client, null).ask()
  view.ask({ ...demand, documentId: 'src/other.ts' })
  view.ask({ ...demand, end: start })
  client.serverCapabilities = { semanticTokensProvider: { full: true, legend } }
  view.ask()
  await advance()
  client.serverCapabilities = {}
  view.ask()
  await advance()
  client.disconnect()
  view.ask()
  await advance()
  expect(requests()).toEqual([])
})

test('a retired pane cancels only its own request on the shared client', async () => {
  const { client, requests, register, sent, reply } = await server()
  register()
  const left = pane(client)
  const right = pane(client)
  left.ask()
  right.ask()
  await advance()
  const old = requests()[0]!
  const current = requests()[1]!
  left.dispose()
  left.ask()
  expect(sent.at(-1)).toMatchObject({ method: '$/cancelRequest', params: { id: old.id } })
  reply(current.id, tokens)
  reply(old.id, tokens)
  await settle()
  expect(requests()).toHaveLength(2)
  expect(left.paints).toEqual([])
  expect(right.paints).toHaveLength(1)
})

test('a demand waits for source publication and disposal cancels a waiting pane', async () => {
  const { client, requests, read, register, reply } = await server()
  const published = Promise.withResolvers<LspPreparedDocumentSource>()
  register(() => published.promise)
  const closed = pane(client)
  const live = pane(client)
  closed.ask()
  live.ask()
  await advance()
  expect(requests()).toEqual([])
  closed.dispose()
  published.resolve(read)
  await settle()
  expect(requests()).toHaveLength(1)
  reply(requests()[0]!.id, tokens)
  await settle()
  expect(closed.paints).toEqual([])
  expect(live.paints).toHaveLength(1)
})

test('a queued response loses to a newer range or a changed source even before the next demand', async () => {
  const { client, requests, register, read, reply } = await server()
  register()
  const view = pane(client)
  view.ask()
  await advance()
  reply(requests()[0]!.id, tokens)
  view.ask({ ...demand, end: source.length })
  await advance()
  read.isCurrent = () => false
  reply(requests()[1]!.id, tokens)
  await settle()
  expect(view.paints).toEqual([])
  expect(view.clears()).toBe(0)
})

test('failed and empty replies clear only the overlay and a later range can paint', async () => {
  const { client, requests, register, reply, fail } = await server()
  register()
  const view = pane(client)
  view.ask()
  await advance()
  fail(requests()[0]!.id)
  await settle()
  view.ask()
  await advance()
  reply(requests()[1]!.id, null)
  await settle()
  view.ask()
  await advance()
  reply(requests()[2]!.id, tokens)
  await settle()
  expect(view.clears()).toBe(2)
  expect(view.paints).toHaveLength(1)
})

test('a dependency refresh cancels stale paint and coalesces with the latest viewport', async () => {
  const { client, requests, register, reply } = await server()
  register()
  const view = pane(client)
  view.ask()
  await advance()
  reply(requests()[0]!.id, tokens)
  view.files.reconciling = true
  view.files.changed.set(1)
  await settle()
  expect(view.paints).toEqual([])
  expect(vi.getTimerCount()).toBe(0)
  view.files.reconciling = false
  view.files.changed.set(2)
  view.ask({ ...demand, end: source.length })
  view.files.changed.set(3)
  await advance()
  expect(requests()).toHaveLength(2)
  expect(requests()[1]!.params).toMatchObject({ range: { end: { line: 2, character: 3 } } })
  reply(requests()[1]!.id, tokens)
  await settle()
  expect(view.paints).toHaveLength(1)
  view.files.changed.set(4)
  view.dispose()
  view.files.changed.set(5)
  expect(vi.getTimerCount()).toBe(0)
})

test('an out-of-date dependency invalidates an unchanged caller before paint', async () => {
  const { client, workspace, register, read, requests, reply } = await server()
  register()
  const dependency = documentUri('src/export.ts')
  const { document } = workspace.openDocumentSnapshot({
    ...read.document,
    uri: dependency,
    sourceSegment: {},
  })
  let current = true
  workspace.registerDocumentSource({
    uri: dependency,
    runtimeSessionId: dependency,
    prepare: () => ({ document, isCurrent: () => current }),
  })
  const view = pane(client)
  view.ask()
  await advance()
  reply(requests()[0]!.id, tokens)
  current = false
  await settle()
  expect(view.paints).toEqual([])
  expect(view.clears()).toBe(0)
})

test('a project resolves opaque editor IDs for requests and keeps them on the painted layer', async () => {
  const { client, register, requests, reply, sent } = await server()
  register()
  using folder = projectDocuments([[path, source]])
  const project = new LanguageProject({
    root: '/',
    policy: { isSource: (name) => name.endsWith('.ts') },
    host: {
      docs: folder.docs,
      currentPath: () => path,
      activeView: () => 'main',
      visiblePaths: () => [path],
      sessionFor: () => undefined,
      openLocation: vi.fn(),
      showReferences: vi.fn(),
      showDrafts: vi.fn(),
    },
  })
  cleanups.push(() => project.dispose())
  const id = 'editor-7'
  let bindings!: WorkbenchLspBindings
  const plugin = project.plugin('main', (options) => {
    bindings = options
    return { name: 'fixture', activate: () => [] }
  })
  bindLspDocumentPaths([plugin], (documentId) => (documentId === id ? path : undefined))
  expect(bindings.capabilities).toEqual(semanticCapabilities)
  expect(bindings.semanticTokens?.scopeAliases).toEqual({ typeAlias: 'type' })
  const view = observe(bindings.semanticTokens!, id, 'typescript')
  view.ask()
  await advance()
  expect(requests()).toEqual([])
  project.setClient({
    workspace: client.workspace,
    request: client.request.bind(client),
    serverCapabilities: client.serverCapabilities,
  })
  await advance()
  expect(requests()[0]?.params).toMatchObject({ textDocument: { uri } })
  reply(requests()[0]!.id, tokens)
  await settle()
  expect(view.paints[0]?.documentId).toBe(id)
  project.files.invalidate()
  await advance()
  project.dispose()
  expect(sent.at(-1)).toMatchObject({
    method: '$/cancelRequest',
    params: { id: requests()[1]!.id },
  })
  reply(requests()[1]!.id, tokens)
  await settle()
  expect(view.paints).toHaveLength(1)
  expect(vi.getTimerCount()).toBe(0)
})
